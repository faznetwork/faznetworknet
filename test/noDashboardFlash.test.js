"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");

test("non-dashboard /admin/* routes prevent pre-paint Dashboard flash and intercept same-SPA sidebar clicks", () => {
  const adminEjs = read("views/admin.ejs");
  const shellOpen = read("views/partials/admin-shell-open.ejs");
  const adminApp = read("public/js/admin-app.js");

  // 1. Inline pre-paint CSS in <head> hides #view-main-dashboard & #pageTitle before body renders
  const headEnd = adminEjs.indexOf("</head>");
  const head = adminEjs.slice(0, headEnd);
  assert.ok(head.includes("html.admin-route-initial #view-main-dashboard{display:none!important}"), "inline head style must hide dashboard before paint");
  assert.ok(head.includes("html.admin-route-initial #pageTitle{visibility:hidden}"), "inline head style must hide default Dashboard title before paint");
  assert.ok(head.includes("document.documentElement.classList.add('admin-route-initial', 'admin-route-restoring')"), "pre-paint script must add admin-route-initial on non-dashboard routes");

  // 2. Neither sidebar hardcodes class="active" on Dashboard link
  assert.ok(!adminEjs.includes('href="/admin/dashboard" class="active"'), "views/admin.ejs must not hardcode active on Dashboard link");
  assert.ok(!shellOpen.includes('href="/admin/dashboard" class="active"'), "admin-shell-open.ejs must not hardcode active on Dashboard link");

  // 3. admin-app.js hides dashboard before non-dashboard dispatch, clears admin-route-initial, and intercepts same-SPA sidebar clicks
  assert.ok(adminApp.includes("STANDALONE_SPA_EXCLUDED"), "admin-app.js must exclude standalone EJS pages from SPA click interception");
  assert.ok(adminApp.includes("event.target.closest('#sidebar a[href]')"), "admin-app.js must intercept same-SPA sidebar clicks");
  assert.ok(adminApp.includes("event.preventDefault();"), "SPA click handler must call preventDefault()");
  assert.ok(adminApp.includes("document.documentElement.classList.remove('admin-route-initial'"), "admin-app.js must clear admin-route-initial after routing/switching");
  assert.ok(adminEjs.includes("/js/admin-app.js?v=no-dash-flash-20261217"), "views/admin.ejs must load bumped admin-app.js?v=no-dash-flash-20261217");
});

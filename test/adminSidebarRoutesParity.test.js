"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const STANDALONE_ADMIN_PAGES = new Set([
  "/admin/reports/collection",
  "/admin/reports/due",
  "/admin/reports/hotspot-revenue",
  "/admin/reports/expenses",
  "/admin/reports/growth-churn",
  "/admin/reports/vat-return",
  "/admin/expenses/add",
  "/admin/expenses/all",
  "/admin/expenses/report",
  "/admin/accounts",
  "/admin/billing-plan",
  "/admin/live-logs",
  "/admin/manage-customer-router",
  "/admin/settings/automation-call"
]);

test("every sidebar /admin/... link in views/admin.ejs maps cleanly through routeFromPath, cleanRoute, routeUrl, and dispatchRoute", () => {
  const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");

  const sbStart = admin.indexOf('id="sidebar"');
  const sbEnd = admin.indexOf("</nav>", sbStart);
  assert.ok(sbStart >= 0 && sbEnd > sbStart, "Admin sidebar markup must exist");
  const sidebar = admin.slice(sbStart, sbEnd);

  const links = [...new Set(
    [...sidebar.matchAll(/href="(\/admin[^"#?]*)"/g)].map((m) => m[1].replace(/\/+$/, "") || "/admin")
  )].sort();
  assert.ok(links.length >= 50, "Expected at least 50 sidebar admin links, found " + links.length);

  const crStart = admin.indexOf("function cleanRoute(route)");
  const rfpStart = admin.indexOf("function routeFromPath(path)");
  const ruStart = admin.indexOf("function routeUrl(route)");
  const drStart = admin.indexOf("function dispatchRoute(route)");
  const drEnd = admin.indexOf("function showAdminNotFound", drStart);
  assert.ok(crStart > 0 && rfpStart > crStart && ruStart > rfpStart && drStart > ruStart && drEnd > drStart,
    "SPA router functions must exist in views/admin.ejs");

  const cleanRouteSrc = admin.slice(crStart, rfpStart);
  const routeFromPathSrc = admin.slice(rfpStart, ruStart);
  const routeUrlSrc = admin.slice(ruStart, drStart);
  const dispatchSrc = admin.slice(drStart, drEnd);

  // Confirm server.js catch-all /admin/* route exists for SPA reloads
  assert.match(server, /app\.get\(\/\^\\\/admin\\\/\.\*\//);

  const failures = [];
  for (const link of links) {
    if (STANDALONE_ADMIN_PAGES.has(link)) continue;
    const escaped = link.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = routeFromPathSrc.match(new RegExp("'" + escaped + "':\\s*\\{([^}]+)\\}"));
    if (!m) {
      failures.push(`${link}: missing in routeFromPath`);
      continue;
    }
    const viewMatch = m[1].match(/view:\s*'([^']+)'/);
    const viewName = viewMatch ? viewMatch[1] : null;
    if (!viewName) {
      failures.push(`${link}: routeFromPath entry has no view`);
      continue;
    }
    const inCleanRoute =
      cleanRouteSrc.includes("route.view === '" + viewName + "'") ||
      cleanRouteSrc.includes("'" + viewName + "'");
    const inRouteUrl =
      routeUrlSrc.includes("normalized.view === '" + viewName + "'") ||
      routeUrlSrc.includes("'" + link + "'");
    const inDispatch = dispatchSrc.includes("case '" + viewName + "':");

    if (!inCleanRoute || !inRouteUrl || !inDispatch) {
      failures.push(`${link} (view=${viewName}): cleanRoute=${inCleanRoute}, routeUrl=${inRouteUrl}, dispatchRoute=${inDispatch}`);
    }
  }

  assert.deepEqual(failures, [], "Broken admin sidebar SPA links found:\n" + failures.join("\n"));
});

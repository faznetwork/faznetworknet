"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");

test("API and Webhooks is a dedicated top-level menu in both sidebars with zero duplicates in Payments/Settings", () => {
  const expectedHrefs = [
    "/admin/api-webhooks/payment-webhooks",
    "/admin/api-webhooks/api-keys",
    "/admin/api-webhooks/logs"
  ];
  for (const file of ["views/admin.ejs", "views/partials/admin-shell-open.ejs"]) {
    const src = read(file);
    const sb = src.slice(src.indexOf('class="sidebar-menu"'), src.indexOf("drawer-account"));
    assert.ok(sb.includes('data-key="menu_api_webhooks"'), file + " missing menu_api_webhooks");
    assert.ok(sb.includes('id="api-webhooks-submenu"'), file + " missing #api-webhooks-submenu");
    assert.ok(!sb.includes('href="/admin/settings/payment-webhooks"'), file + " must not duplicate payment-webhooks in Payments");
    assert.ok(!sb.includes('href="/admin/settings/webhooks"'), file + " must not duplicate settings/webhooks in Settings");
    const subStart = sb.indexOf('id="api-webhooks-submenu"');
    const subEnd = sb.indexOf("</ul>", subStart);
    const sub = sb.slice(subStart, subEnd);
    const hrefs = [...sub.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(hrefs, expectedHrefs, file + " API and Webhooks submenu links mismatch");
    // RBAC gated to super_admin,tenant_admin
    const menuItemStart = sb.lastIndexOf("<li class=\"menu-item\"", subStart);
    assert.ok(sb.slice(menuItemStart, subStart).includes('data-rbac-roles="super_admin,tenant_admin"'), file + " must RBAC-gate API and Webhooks");
  }
});

test("live incoming webhook endpoints remain untouched and legacy admin URLs remain backward-compatible", () => {
  const server = read("server.js");
  const payRoutes = read("routes/paymentRoutes.js");
  const pgwRoutes = read("routes/pgwRoutes.js");
  assert.ok(payRoutes.includes('router.post("/webhooks/macrodroid-sms"'));
  assert.ok(payRoutes.includes('router.post("/forward"'));
  assert.ok(server.includes('app.post("*",paymentController.dynamicWebhook)'));
  assert.ok(pgwRoutes.includes('router.post("/callback/:provider/:outcome"'));

  // New canonical + legacy admin routes
  assert.ok(server.includes('app.get("/admin/api-webhooks"'));
  assert.ok(server.includes('/^\\/admin\\/api-webhooks\\/(payment-webhooks|api-keys|logs)\\/?$/'));
  assert.ok(server.includes('payment-webhooks|sms-alerts|hotspot-portal|webhooks'));

  // admin-shell activeHrefFor maps legacy paths to new canonical paths
  global.window = { __fazAdminShellBound: false, innerWidth: 1200, addEventListener() {} };
  global.document = { readyState: "loading", addEventListener() {} };
  delete require.cache[require.resolve("../public/js/admin-shell.js")];
  const { activeHrefFor } = require("../public/js/admin-shell.js");
  assert.equal(activeHrefFor("/admin/settings/payment-webhooks", ""), "/admin/api-webhooks/payment-webhooks");
  assert.equal(activeHrefFor("/admin/settings/webhooks", ""), "/admin/api-webhooks/api-keys");
  assert.equal(activeHrefFor("/admin/api-webhooks/logs", ""), "/admin/api-webhooks/logs");
  delete global.window; delete global.document;
});

test("webhookSettingsController.logs enforces strict tenant_id isolation (no || 1 fallback) and i18n parity", async () => {
  const ctrlSrc = read("controllers/webhookSettingsController.js");
  assert.ok(!ctrlSrc.includes("|| 1"), "webhookSettingsController must not have || 1 fallback");
  assert.match(ctrlSrc, /FROM payment_webhook_quarantine WHERE tenant_id=\$1/);

  const ctrl = require("../controllers/webhookSettingsController");
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    status(c) { this.statusCode = c; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    json(b) { this.body = b; return this; }
  };
  await ctrl.logs({ tenantId: 0, query: {} }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);

  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  for (const k of ["menu_api_webhooks", "api_keys_webhooks", "webhook_logs", "webhook_logs_subtitle", "webhook_rejection_code", "webhook_payload"]) {
    assert.ok(en[k] && bn[k], "missing i18n key " + k);
  }
});

test("all 3 /admin/api-webhooks/* routes are registered in admin-app.js SPA router with fresh cache-buster (no 404 fallback)", () => {
  const adminApp = read("public/js/admin-app.js");
  const adminEjs = read("views/admin.ejs");
  assert.ok(adminEjs.includes('/js/admin-app.js?v=static-ip-pool-modal-20261218'), "views/admin.ejs must load bumped admin-app.js?v=static-ip-pool-modal-20261218");

  const expectedMap = [
    ["/admin/api-webhooks/payment-webhooks", "payments"],
    ["/admin/api-webhooks/api-keys", "webhooks"],
    ["/admin/api-webhooks/logs", "webhook-logs"]
  ];
  for (const [routePath, section] of expectedMap) {
    assert.ok(
      adminApp.includes(`'${routePath}': { view: 'settings', section: '${section}' }`),
      `routeFromPath missing ${routePath} -> ${section}`
    );
  }
  assert.match(adminApp, /sections = \['brand', 'billing', 'payments', 'sms', 'hotspot-portal', 'webhooks', 'webhook-logs', 'automation-call'\]/);
  assert.match(adminApp, /validTargets = \['brand', 'billing', 'payments', 'sms', 'hotspot-portal', 'webhooks', 'webhook-logs', 'automation-call'\]/);
  assert.ok(adminApp.includes("case 'settings':"), "dispatchRoute must handle settings view");
  assert.ok(adminApp.includes("No admin view is registered for"), "showAdminNotFound fallback exists for truly unknown paths only");
});

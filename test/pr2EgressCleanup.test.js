"use strict";
// PR2: egress optimization, hot indexes, dead-code cleanup (2026-12-12).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("static assets serve before session middleware", () => {
  const server = read("server.js");
  assert.ok(server.indexOf("express.static") < server.indexOf("app.use(sessionMiddleware)"));
  assert.ok(server.indexOf('"/login.html"') < server.indexOf("express.static"), "login.html redirect must shadow static file");
});

test("brand media cached with ETag and invalidated on save/delete", () => {
  const src = read("controllers/brandMediaController.js");
  assert.match(src, /max-age=31536000, immutable/); assert.match(src, /public, max-age=300/);
  assert.match(src, /status\(304\)/);
  assert.match(src, /invalidateBrandMediaCache\(tenantId, slot\)/);
});

test("idle backoff and prober stamp throttle", () => {
  assert.match(read("services/emailWorker.js"), /wakeEmailWorker/);
  assert.match(read("services/emailOutboxService.js"), /wakeEmailWorker/);
  assert.match(read("jobs/hotspotRenewalReconciliation.js"), /120/);
  const prober = read("services/routerStatusProber.js");
  assert.match(prober, /last_seen_at < NOW\(\) - INTERVAL '5 minutes'/);
  assert.ok(!/SET last_seen_at = NOW\(\), updated_at/.test(prober));
});

test("hot indexes in schema and boot init", () => {
  for (const name of ["idx_pppoe_live_sessions_tenant_username_lower", "idx_customers_tenant_status_expiration", "idx_hotspot_vouchers_tenant_status_expires", "idx_transactions_tenant_status_created", "idx_transactions_trx_id_upper_trim"]) {
    assert.ok(read("db/schema.sql").includes(name), name + " in schema");
    assert.ok(read("db/init.js").includes(name), name + " in init");
  }
  assert.match(read("jobs/networkDiscovery.js"), /pruneOldObservations/);
});

test("dead files removed, automation-call partial kept (included by admin)", () => {
  for (const f of ["routes/webhookRoutes.js", "controllers/pppoePublicPaymentApi.js", "controllers/hotspotProfileController.js", "views/accept-invitation-success.ejs"]) {
    assert.ok(!fs.existsSync(path.join(root, f)), f + " removed");
  }
  assert.ok(fs.existsSync(path.join(root, "views/automation-call.ejs")));
  assert.match(read("views/admin.ejs"), /include\('automation-call'\)/);
  assert.ok(!read("routes/reportRoutes.js").includes('router.post("/cash-handovers"'));
});

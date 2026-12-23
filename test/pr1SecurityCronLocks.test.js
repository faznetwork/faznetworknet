"use strict";
// PR1: security, multi-tenant cron & lock fixes (2026-12-12 audit follow-up).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("sync-sessions stays token-guarded and tenant fail-closed (not public)", () => {
  const controller = read("controllers/pppoeController.js");
  assert.match(controller, /function authenticatePppoeAgent/);
  assert.match(controller, /PPPOE_SESSION_SYNC_TOKEN/);
  assert.match(controller, /status\(401\)/);
  assert.match(controller, /Tenant could not be resolved/);
  const server = read("server.js");
  assert.match(server, /app\.post\("\/api\/pppoe\/sync-sessions"/);
  // No frontend button calls it: it is the MikroTik push ingest only.
  for (const dir of ["views", "public/js"]) {
    for (const file of fs.readdirSync(path.join(root, dir))) {
      if (!/\.(ejs|js)$/.test(file)) continue;
      assert.ok(!read(path.join(dir, file)).includes("sync-sessions"), `${dir}/${file} must not call sync-sessions`);
    }
  }
});

test("dynamicWebhook caches path, never 503s or shadows on DB failure", () => {
  const src = read("controllers/paymentController.js");
  const fn = src.slice(src.indexOf("async function dynamicWebhook"), src.indexOf("async function matchAmount"));
  assert.match(fn, /configuredWebhookPath/);
  assert.match(src, /dynamicWebhookPathCache/);
  assert.match(fn, /return next\(\);/);
  assert.ok(!/errorResponse\(res,error,503\)/.test(fn), "DB failure must pass through, not 503 all POSTs");
  assert.match(src, /invalidateDynamicWebhookCache/);
  const settings = read("controllers/settingsController.js");
  assert.match(settings, /invalidateDynamicWebhookCache\(tid\)/);
});

test("global error handler returns JSON on /api and boot starts all jobs with retry", () => {
  const server = read("server.js");
  assert.match(server, /app\.use\(\(err,req,res,next\)=>/);
  assert.match(server, /startsWith\("\/api\/"\)/);
  assert.match(server, /function startAllJobs/);
  assert.match(server, /initializeDatabaseWithRetry/);
  for (const job of ["startBillingCron", "startVpnExpirationCron", "startTenantExpirationCron", "startRouterBackupCron", "startNetworkDiscovery", "startHotspotAutoHeal", "startHotspotExpirationCleanup", "startHotspotRetentionCleanup"]) {
    assert.ok(server.includes(job), `boot must start ${job}`);
  }
});

test("email outbox claim carries tenant_id and worker runs in tenant context", () => {
  const outbox = read("services/emailOutboxService.js");
  assert.match(outbox, /RETURNING job\.id,job\.tenant_id/);
  assert.match(outbox, /tenant_id/);
  const worker = read("services/emailWorker.js");
  assert.match(worker, /tenantContext\.parseValidTenantId\(job\?\.tenant_id\)/);
  assert.doesNotMatch(worker, /job\.tenant_id \|\| 1/);
  assert.match(worker, /runWithTenant\(\s*\{ tenantId, isRoot: tenantId === 1 \}/);
});

test("advisory lock keys are unique across jobs and required jobs are locked", () => {
  const keys = [];
  for (const file of fs.readdirSync(path.join(root, "jobs"))) {
    if (!file.endsWith(".js")) continue;
    const src = read(path.join("jobs", file));
    for (const m of src.matchAll(/20\d{6}/g)) keys.push([m[0], file]);
  }
  const seen = new Map();
  for (const [key, file] of keys) {
    if (seen.has(key) && seen.get(key) !== file) assert.fail(`lock key ${key} shared by ${seen.get(key)} and ${file}`);
    seen.set(key, file);
  }
  for (const file of ["billingCron.js", "hotspotAutoHeal.js", "hotspotExpirationCleanup.js", "networkDiscovery.js", "routerBackupCron.js", "vpnExpirationCron.js"]) {
    const src = read(path.join("jobs", file));
    assert.match(src, /acquireJobLease/, `${file} must take a Supavisor-safe job lease`);
    assert.doesNotMatch(src, /pg_try_advisory_lock|pg_advisory_unlock/, `${file} must not use session-level advisory locks`);
  }
});

test("vpn expiry disables CHR before marking expired (retry-safe)", () => {
  const src = read("jobs/vpnExpirationCron.js");
  const chrAt = src.indexOf("setChrSecretDisabled");
  const updateAt = src.indexOf("SET status='expired'");
  assert.ok(chrAt > -1 && updateAt > chrAt, "CHR disable must precede the expired UPDATE");
  assert.match(src, /will retry next run/);
});

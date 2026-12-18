"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function collectJsFiles(dirs) {
  const files = [];
  for (const dir of dirs) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.statSync(abs);
    if (stat.isFile()) {
      files.push(dir);
      continue;
    }
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...collectJsFiles([rel]));
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        files.push(rel);
      }
    }
  }
  return files;
}

test("zero session-level pg_try_advisory_lock / pg_advisory_lock / pg_advisory_unlock calls remain across runtime code", () => {
  const runtimeFiles = collectJsFiles(["jobs", "services", "controllers", "routes", "utils", "server.js"]);
  assert.ok(runtimeFiles.length > 30, "expected runtime JS files");
  const forbidden = /\bpg_(?:try_)?advisory_(?:lock|unlock)(?:_shared)?\b/i;

  for (const rel of runtimeFiles) {
    const code = stripComments(read(rel));
    assert.doesNotMatch(
      code,
      forbidden,
      `${rel} must NOT call session-level pg_try_advisory_lock / pg_advisory_lock / pg_advisory_unlock (unsafe on Supavisor port 6543; use jobLeaseService or pg_advisory_xact_lock)`
    );
  }
});

test("transaction-scoped pg_advisory_xact_lock calls remain intact in transactional services and controllers", () => {
  for (const rel of [
    "services/invoiceService.js",
    "services/customerWalletService.js",
    "services/resellerFinanceService.js",
    "controllers/hotspotAuthController.js",
    "controllers/paymentController.js",
    "controllers/routerDeviceController.js"
  ]) {
    assert.match(read(rel), /\bpg_advisory_xact_lock\b/, `${rel} must keep its transaction-scoped pg_advisory_xact_lock`);
  }
});

test("all 14 background cron jobs use jobLeaseService with unique lock keys and unique descriptive job_name values", () => {
  const expectedJobs = [
    ["jobs/billingCron.js", ["billing_expiration", "billing_expiry_warnings"]],
    ["jobs/customerStatusSnapshot.js", ["customer_status_snapshot"]],
    ["jobs/customerUsageCollector.js", ["customer_usage_collector"]],
    ["jobs/dailyOwnerDigest.js", ["daily_owner_digest"]],
    ["jobs/fupEvaluator.js", ["fup_evaluator"]],
    ["jobs/hotspotAutoHeal.js", ["hotspot_auto_heal"]],
    ["jobs/hotspotExpirationCleanup.js", ["hotspot_expiration_cleanup", "hotspot_retention_cleanup"]],
    ["jobs/hotspotUsageCollector.js", ["hotspot_usage_collector"]],
    ["jobs/networkDiscovery.js", ["network_discovery"]],
    ["jobs/routerBackupCron.js", ["router_backup"]],
    ["jobs/routerTempForwardCleanup.js", ["router_temp_forward_cleanup"]],
    ["jobs/tenantExpirationCron.js", ["tenant_expiration"]],
    ["jobs/tenantUsageMetering.js", ["tenant_usage_metering"]],
    ["jobs/vpnExpirationCron.js", ["vpn_expiration"]]
  ];

  const seenJobNames = new Set();
  for (const [file, names] of expectedJobs) {
    const src = read(file);
    assert.match(src, /services\/jobLeaseService/, `${file} must import jobLeaseService`);
    assert.match(src, /acquireJobLease/, `${file} must call acquireJobLease`);
    assert.match(src, /\.release\(/, `${file} must release its lease in finally`);
    for (const name of names) {
      assert.ok(src.includes(name), `${file} must define descriptive jobName '${name}'`);
      assert.ok(!seenJobNames.has(name), `duplicate jobName '${name}'`);
      seenJobNames.add(name);
    }
  }
});

test("jobLeaseService persists job_name, blocks concurrent owners until TTL expiry, and releases by owner_token", async () => {
  const { acquireJobLease } = require("../services/jobLeaseService");
  let nowMs = 1_700_000_000_000;
  const rows = new Map();
  const fakeDb = {
    query: async (sql, params = []) => {
      if (sql.includes("CREATE TABLE")) return { rows: [] };
      if (sql.includes("INSERT INTO job_leases")) {
        const [key, pid, token, ttlMs, jobName] = params;
        const cur = rows.get(key);
        if (!cur || cur.expiresAt < nowMs) {
          rows.set(key, { pid, token, jobName, expiresAt: nowMs + Number(ttlMs) });
          return { rows: [{ owner_token: token }] };
        }
        return { rows: [] };
      }
      if (sql.includes("DELETE FROM job_leases")) {
        const [key, token] = params;
        const cur = rows.get(key);
        if (cur && cur.token === token) rows.delete(key);
        return { rows: [] };
      }
      return { rows: [] };
    }
  };

  const first = await acquireJobLease(fakeDb, 20261215, { jobName: "hotspot_expiration_cleanup", ttlMs: 60_000 });
  assert.equal(first.acquired, true);
  assert.equal(rows.get(20261215).jobName, "hotspot_expiration_cleanup");

  const blocked = await acquireJobLease(fakeDb, 20261215, { jobName: "hotspot_expiration_cleanup", ttlMs: 60_000 });
  assert.equal(blocked.acquired, false);

  // Crash recovery: once TTL expires, another instance automatically reclaims the lease.
  nowMs += 61_000;
  const reclaimed = await acquireJobLease(fakeDb, 20261215, { jobName: "hotspot_expiration_cleanup", ttlMs: 60_000 });
  assert.equal(reclaimed.acquired, true);

  // Stale release from first owner cannot delete reclaimed owner's lease!
  await first.release();
  assert.ok(rows.has(20261215), "stale owner release must not drop new owner's lease");

  await reclaimed.release();
  assert.ok(!rows.has(20261215), "current owner release clears lease cleanly");
});

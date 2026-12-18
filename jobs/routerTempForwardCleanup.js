"use strict";

// Removes expired temporary dst-nat forwards (Customer 360 router remote
// access). Runs every minute; advisory-locked so only one instance cleans
// at a time. Router failures leave rows active for the next retry.

const db = require("../db");
const tenantContext = require("../services/tenantContext");
const { cleanupExpiredForTenant } = require("../services/routerRemoteService");
const { acquireJobLease } = require("../services/jobLeaseService");

const CLEANUP_LOCK_KEY = 20261220; // unique job lease key (see other jobs)
const CLEANUP_LEASE_TTL_MS = 55000;
let running = false;

async function runRouterTempForwardCleanup(options = {}) {
  if (running) return { skipped: true };
  running = true;
  const query = options.query || db.query.bind(db);
  const forEach = options.forEachActiveTenant || tenantContext.forEachActiveTenant;
  const mikrotik = options.mikrotik || require("../services/mikrotikService");
  let lease = null;
  try {
    if (!options.skipLock && typeof db.query === "function") {
      try {
        lease = await acquireJobLease(db, CLEANUP_LOCK_KEY, { jobName: "router_temp_forward_cleanup", ttlMs: CLEANUP_LEASE_TTL_MS });
        if (!lease.acquired) return { skipped: true, reason: "lock-held" };
      } catch (e) { console.warn("[ROUTER-TEMP-FORWARD] Lease unavailable:", e.message); }
    }
    const results = await forEach((tenantId) =>
      cleanupExpiredForTenant({ query, tenantId, mikrotik, now: options.now || new Date() }));
    const removed = (results || []).reduce((sum, r) => sum + (r.ok ? Number(r.value?.removed || 0) : 0), 0);
    const failed = (results || []).reduce((sum, r) => sum + (r.ok ? Number(r.value?.failed || 0) : 0), 0);
    return { tenants: (results || []).length, removed, failed };
  } catch (e) {
    console.error("[ROUTER-TEMP-FORWARD] Cleanup failed:", e.message);
    return { tenants: 0, removed: 0, failed: 0, error: e.message };
  } finally {
    running = false;
    if (lease && typeof lease.release === "function") await lease.release();
  }
}

function startRouterTempForwardCleanup() {
  if (process.env.NODE_ENV === "test") return null;
  const timer = setInterval(
    () => runRouterTempForwardCleanup().catch((e) => console.error("[ROUTER-TEMP-FORWARD] Scheduled run failed:", e.message)),
    60 * 1000
  );
  if (typeof timer.unref === "function") timer.unref();
  // Expired forwards from before a restart/deploy are removed at boot too.
  runRouterTempForwardCleanup().catch((e) => console.error("[ROUTER-TEMP-FORWARD] Boot run failed:", e.message));
  return timer;
}

module.exports = { runRouterTempForwardCleanup, startRouterTempForwardCleanup, CLEANUP_LOCK_KEY };

"use strict";

// Removes expired temporary dst-nat forwards (Customer 360 router remote
// access). Runs every minute; advisory-locked so only one instance cleans
// at a time. Router failures leave rows active for the next retry.

const db = require("../db");
const tenantContext = require("../services/tenantContext");
const { cleanupExpiredForTenant } = require("../services/routerRemoteService");

const CLEANUP_LOCK_KEY = 20261220; // unique advisory lock (see other jobs)
let running = false;

async function runRouterTempForwardCleanup(options = {}) {
  if (running) return { skipped: true };
  running = true;
  const query = options.query || db.query.bind(db);
  const forEach = options.forEachActiveTenant || tenantContext.forEachActiveTenant;
  const mikrotik = options.mikrotik || require("../services/mikrotikService");
  let lockClient = null, lockHeld = false;
  try {
    if (!options.skipLock && typeof db.getPool === "function") {
      try {
        lockClient = await db.getPool().connect();
        const lockRes = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [CLEANUP_LOCK_KEY]);
        lockHeld = lockRes.rows?.[0]?.locked === true;
        if (!lockHeld) return { skipped: true, reason: "lock-held" };
      } catch (e) { console.warn("[ROUTER-TEMP-FORWARD] Advisory lock unavailable:", e.message); }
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
    if (lockClient) {
      try { if (lockHeld) await lockClient.query("SELECT pg_advisory_unlock($1)", [CLEANUP_LOCK_KEY]); } catch (_) {}
      lockClient.release();
    }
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

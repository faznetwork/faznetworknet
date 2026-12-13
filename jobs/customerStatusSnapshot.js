"use strict";

// Area #4 PR1: daily customer-status aggregate snapshot for churn reporting.
// Aggregate counts only (status x package x POP x reseller), one INSERT per
// tenant per day, idempotent on re-run.

const db = require("../db");
const tenantContext = require("../services/tenantContext");
const { snapshotForTenant, dhakaDate } = require("../services/churnService");

const SNAPSHOT_LOCK_KEY = 20261219; // unique advisory lock (see other jobs)
let running = false;

async function runCustomerStatusSnapshot(options = {}) {
  if (running) return { skipped: true };
  running = true;
  const query = options.query || db.query.bind(db);
  const snapshotDate = options.snapshotDate || dhakaDate(options.now instanceof Date ? options.now : new Date());
  const forEach = options.forEachActiveTenant || tenantContext.forEachActiveTenant;
  let lockClient = null, lockHeld = false;
  try {
    if (!options.skipLock && typeof db.getPool === "function") {
      try {
        lockClient = await db.getPool().connect();
        const lockRes = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [SNAPSHOT_LOCK_KEY]);
        lockHeld = lockRes.rows?.[0]?.locked === true;
        if (!lockHeld) return { skipped: true, reason: "lock-held" };
      } catch (e) { console.warn("[CHURN-SNAPSHOT] Advisory lock unavailable:", e.message); }
    }
    const results = await forEach((tenantId) => snapshotForTenant(query, tenantId, snapshotDate));
    const rows = (results || []).reduce((sum, r) => sum + (r.ok ? Number(r.value?.rows || 0) : 0), 0);
    return { snapshotDate, tenants: (results || []).length, rows };
  } catch (e) {
    console.error("[CHURN-SNAPSHOT] Job failed:", e.message);
    return { snapshotDate, tenants: 0, rows: 0, error: e.message };
  } finally {
    running = false;
    if (lockClient) {
      try { if (lockHeld) await lockClient.query("SELECT pg_advisory_unlock($1)", [SNAPSHOT_LOCK_KEY]); } catch (_) {}
      lockClient.release();
    }
  }
}

function startCustomerStatusSnapshot() {
  if (process.env.NODE_ENV === "test") return null;
  // Hourly check; the snapshot upsert is idempotent per Dhaka day, so the
  // first run after midnight creates the day and later runs just refresh it.
  const timer = setInterval(
    () => runCustomerStatusSnapshot().catch((e) => console.error("[CHURN-SNAPSHOT] Scheduled run failed:", e.message)),
    60 * 60 * 1000
  );
  if (typeof timer.unref === "function") timer.unref();
  // Capture today's baseline at boot too (deploy days would otherwise miss).
  runCustomerStatusSnapshot().catch((e) => console.error("[CHURN-SNAPSHOT] Boot run failed:", e.message));
  return timer;
}

module.exports = { runCustomerStatusSnapshot, startCustomerStatusSnapshot, SNAPSHOT_LOCK_KEY };

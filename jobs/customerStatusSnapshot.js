"use strict";

// Area #4 PR1: daily customer-status aggregate snapshot for churn reporting.
// Aggregate counts only (status x package x POP x reseller), one INSERT per
// tenant per day, idempotent on re-run.

const db = require("../db");
const tenantContext = require("../services/tenantContext");
const { snapshotForTenant, dhakaDate } = require("../services/churnService");
const { acquireJobLease } = require("../services/jobLeaseService");

const SNAPSHOT_LOCK_KEY = 20261219; // unique job lease key (see other jobs)
const SNAPSHOT_LEASE_TTL_MS = 300000;
let running = false;

async function runCustomerStatusSnapshot(options = {}) {
  if (running) return { skipped: true };
  running = true;
  const query = options.query || db.query.bind(db);
  const snapshotDate = options.snapshotDate || dhakaDate(options.now instanceof Date ? options.now : new Date());
  const forEach = options.forEachActiveTenant || tenantContext.forEachActiveTenant;
  let lease = null;
  try {
    if (!options.skipLock && typeof db.query === "function") {
      try {
        lease = await acquireJobLease(db, SNAPSHOT_LOCK_KEY, { jobName: "customer_status_snapshot", ttlMs: SNAPSHOT_LEASE_TTL_MS });
        if (!lease.acquired) return { skipped: true, reason: "lock-held" };
      } catch (e) { console.warn("[CHURN-SNAPSHOT] Lease unavailable:", e.message); }
    }
    const results = await forEach((tenantId) => snapshotForTenant(query, tenantId, snapshotDate));
    const rows = (results || []).reduce((sum, r) => sum + (r.ok ? Number(r.value?.rows || 0) : 0), 0);
    return { snapshotDate, tenants: (results || []).length, rows };
  } catch (e) {
    console.error("[CHURN-SNAPSHOT] Job failed:", e.message);
    return { snapshotDate, tenants: 0, rows: 0, error: e.message };
  } finally {
    running = false;
    if (lease && typeof lease.release === "function") await lease.release();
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

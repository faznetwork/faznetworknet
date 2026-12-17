"use strict";

// PR3 nightly metering: one aggregate snapshot row per tenant per Dhaka
// day (active subscribers / total customers / routers). Advisory-locked,
// idempotent upsert, zero router polling.

const db = require("../db");
const billing = require("../services/saasBillingService");

const METERING_LOCK_KEY = 20261221;
let running = false;

async function runTenantUsageMetering({ query = db.query.bind(db), skipLock = false, now = new Date() } = {}) {
  if (running) return { skipped: true };
  running = true;
  let lockClient = null;
  let lockHeld = false;
  try {
    if (!skipLock && typeof db.getPool === "function") {
      try {
        lockClient = await db.getPool().connect();
        const lockRes = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [METERING_LOCK_KEY]);
        lockHeld = lockRes.rows?.[0]?.locked === true;
        if (!lockHeld) return { skipped: true, reason: "lock-held" };
      } catch (lockErr) {
        console.warn("[TENANT METERING] Advisory lock unavailable:", lockErr.message);
      }
    }
    const tenantContext = require("../services/tenantContext");
    const result = await tenantContext.runUnscoped(() => billing.snapshotUsage({ db: { query }, now }));
    return { ...result, skipped: false };
  } catch (error) {
    console.error("[TENANT METERING] Failed:", error?.message || error);
    return { skipped: false, error: error.message };
  } finally {
    running = false;
    if (lockClient) {
      try {
        if (lockHeld) await lockClient.query("SELECT pg_advisory_unlock($1)", [METERING_LOCK_KEY]);
      } catch (_) {}
      lockClient.release();
    }
  }
}

function startTenantUsageMetering() {
  runTenantUsageMetering().catch((e) => console.error("[TENANT METERING] Initial run failed:", e.message));
  // Hourly check; the (tenant, Dhaka date) upsert keeps one row per day and
  // the last run of the day is the nightly figure.
  return setInterval(
    () => runTenantUsageMetering().catch((e) => console.error("[TENANT METERING] Scheduled run failed:", e.message)),
    60 * 60 * 1000
  );
}

module.exports = { runTenantUsageMetering, startTenantUsageMetering, METERING_LOCK_KEY };

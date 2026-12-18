"use strict";

const db = require("../db");
const mikrotikService = require("../services/mikrotikService");
const routerBackupService = require("../services/routerBackupService");
const tenantContext = require("../services/tenantContext");
const { acquireJobLease } = require("../services/jobLeaseService");

const ROUTER_BACKUP_LOCK_KEY = 20261210;
const ROUTER_BACKUP_LEASE_TTL_MS = 600000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000; // Check hourly; runs once per 23h per router
let running = false;

async function runScheduledRouterBackups({ force = false } = {}) {
  if (running) return { skipped: true, reason: "already-running" };
  running = true;
  let lease = null;
  let backedUp = 0;
  let unchanged = 0;
  let failed = 0;

  try {
    try {
      lease = await acquireJobLease(db, ROUTER_BACKUP_LOCK_KEY, { jobName: "router_backup", ttlMs: ROUTER_BACKUP_LEASE_TTL_MS });
      if (!lease.acquired) {
        return { skipped: true, reason: "lock-held" };
      }
    } catch (lockErr) {
      console.warn("[ROUTER BACKUP] Lease unavailable:", lockErr.message);
    }

    let totalPruned = 0;
    await tenantContext.forEachActiveTenant(async (tenantId) => {
      const routersRes = await db.query(
        `SELECT id, router_name, host, api_port, username, password_encrypted, use_ssl, api_type, timeout_ms, is_active, status
           FROM router_devices
          ORDER BY is_active DESC, id ASC`
      );

      for (const router of routersRes.rows || []) {
        try {
          if (!force) {
            const recent = await db.query(
              `SELECT 1 FROM router_config_backups
                WHERE router_device_id = $1
                  AND backup_type = 'scheduled'
                  AND created_at > NOW() - INTERVAL '23 hours'
                LIMIT 1`,
              [router.id]
            );
            if (recent.rows?.length) continue;
          }
          const runtime = await mikrotikService.runtimePool.getRuntime(router);
          const brand = await require("../services/appSettings").getBrandSettings().catch(() => ({}));
          const result = await routerBackupService.createRouterBackup({
            router,
            runtime,
            backupType: "scheduled",
            createdBy: "nightly-cron",
            tenantId,
            companyName: String(brand.company_name || "").trim()
          });
          if (result.skipped) unchanged += 1;
          else backedUp += 1;
        } catch (err) {
          failed += 1;
          console.warn(`[ROUTER BACKUP] Scheduled backup failed for ${router.router_name || router.host}:`, err.message);
        }
      }

      const pruned = await routerBackupService.pruneOldBackups({ tenantId }).catch(() => ({ deleted: 0, retentionDays: 30 }));
      totalPruned += Number(pruned.deleted || 0);
    });

    if (backedUp || unchanged || failed || totalPruned) {
      console.log("[ROUTER BACKUP] Completed.", JSON.stringify({ backedUp, unchanged, failed, pruned: totalPruned }));
    }
    return { backedUp, unchanged, failed, pruned: totalPruned };
  } catch (err) {
    console.error("[ROUTER BACKUP] Cron error:", err.message);
    return { backedUp, unchanged, failed: failed + 1, error: err.message };
  } finally {
    running = false;
    if (lease && typeof lease.release === "function") await lease.release();
  }
}

function startRouterBackupCron() {
  // Delay initial run by 2 minutes after boot so startup traffic settles.
  setTimeout(() => {
    runScheduledRouterBackups().catch((e) => console.warn("[ROUTER BACKUP] Initial check failed:", e.message));
  }, 2 * 60 * 1000).unref();
  return setInterval(() => {
    runScheduledRouterBackups().catch((e) => console.warn("[ROUTER BACKUP] Scheduled run failed:", e.message));
  }, CHECK_INTERVAL_MS);
}

module.exports = { runScheduledRouterBackups, startRouterBackupCron };

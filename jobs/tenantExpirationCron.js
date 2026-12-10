"use strict";

const db = require("../db");
const emailService = require("../services/emailService");
const { invalidateTenantCache } = require("../middleware/tenantResolver");

const TENANT_EXPIRY_LOCK_KEY = 20261211;
let running = false;

async function runTenantExpiration({
  query = db.query.bind(db),
  emailSvc = emailService,
  skipLock = false
} = {}) {
  if (running) return { skipped: true };
  running = true;
  let lockClient = null;
  let lockHeld = false;
  let warned = 0;
  let suspended = 0;
  let failed = 0;

  try {
    if (!skipLock && typeof db.getPool === "function") {
      try {
        lockClient = await db.getPool().connect();
        const lockRes = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [
          TENANT_EXPIRY_LOCK_KEY
        ]);
        lockHeld = lockRes.rows?.[0]?.locked === true;
        if (!lockHeld) return { skipped: true, reason: "lock-held" };
      } catch (lockErr) {
        console.warn("[TENANT EXPIRY] Advisory lock unavailable:", lockErr.message);
      }
    }

    // 1. Send 3-day expiry warning emails
    const expiringSoon = await query(
      `SELECT id, name, slug, owner_email, expires_at, plan_name
         FROM tenants
        WHERE is_root = FALSE
          AND status IN ('active', 'trial')
          AND expires_at > NOW()
          AND expires_at <= NOW() + INTERVAL '3 days'
          AND (expiry_warned_at IS NULL OR expiry_warned_at < expires_at - INTERVAL '4 days')
        ORDER BY id ASC`
    );

    for (const tenant of expiringSoon.rows || []) {
      try {
        const expText = new Date(tenant.expires_at).toLocaleDateString("en-GB", {
          timeZone: "Asia/Dhaka",
          dateStyle: "medium"
        });
        await emailSvc.sendEmail({
          to: tenant.owner_email,
          subject: `Action Required: ${tenant.name} workspace expires on ${expText}`,
          text: `Hello,\n\nYour ISP SaaS workspace "${tenant.name}" (${tenant.plan_name}) will expire on ${expText}. Please renew your subscription to avoid automatic suspension.`,
          html: `<p>Hello,</p><p>Your ISP SaaS workspace <strong>${tenant.name}</strong> (${tenant.plan_name}) will expire on <strong>${expText}</strong>.</p><p>Please renew your subscription to avoid automatic suspension.</p>`
        });
        await query("UPDATE tenants SET expiry_warned_at = NOW(), updated_at = NOW() WHERE id = $1", [
          tenant.id
        ]);
        warned += 1;
      } catch (err) {
        failed += 1;
        console.warn(`[TENANT EXPIRY] Warning email failed for tenant #${tenant.id}:`, err?.message || err);
      }
    }

    // 2. Auto-suspend expired non-root tenants
    const expiredRes = await query(
      `UPDATE tenants
          SET status = 'suspended',
              updated_at = NOW()
        WHERE is_root = FALSE
          AND status IN ('active', 'trial')
          AND expires_at <= NOW()
        RETURNING id, slug, name`
    );
    suspended = (expiredRes.rows || []).length;
    if (suspended > 0) {
      invalidateTenantCache();
    }

    if (warned || suspended || failed) {
      console.log(`[TENANT EXPIRY] warned=${warned} suspended=${suspended} failed=${failed}`);
    }
    return { warned, suspended, failed };
  } catch (error) {
    console.error("[TENANT EXPIRY] Cron failed:", error?.message || error);
    return { warned, suspended, failed: failed + 1, error: error.message };
  } finally {
    running = false;
    if (lockClient) {
      try {
        if (lockHeld) await lockClient.query("SELECT pg_advisory_unlock($1)", [TENANT_EXPIRY_LOCK_KEY]);
      } catch (_) {}
      lockClient.release();
    }
  }
}

function startTenantExpirationCron() {
  runTenantExpiration().catch((e) => console.error("[TENANT EXPIRY] Initial check failed:", e.message));
  return setInterval(
    () => runTenantExpiration().catch((e) => console.error("[TENANT EXPIRY] Scheduled check failed:", e.message)),
    6 * 60 * 60 * 1000 // every 6 hours
  );
}

module.exports = { runTenantExpiration, startTenantExpirationCron };

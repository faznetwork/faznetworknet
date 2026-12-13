"use strict";

// PR3 dunning ladder: T-7 / T-3 / T-0 warnings, +3 grace notice,
// +7 suspend. Each stage+channel is sent once per expiry period
// (tenant_billing_events unique guard). Email always; WhatsApp when the
// tenant has an owner/support phone and the root session is linked.

const db = require("../db");
const emailService = require("../services/emailService");
const tenantContext = require("../services/tenantContext");
const billing = require("../services/saasBillingService");
const { invalidateTenantCache } = require("../middleware/tenantResolver");

const TENANT_EXPIRY_LOCK_KEY = 20261211;
let running = false;

const STAGE_TEXT = {
  warn_7: "expires in about 7 days",
  warn_3: "expires in about 3 days",
  expired_0: "has expired today. You are in the 7-day grace period",
  grace_3: "expired 3 days ago. Grace ends in 4 days, then the workspace will be suspended",
  suspend: "has been suspended after the grace period. Open Billing & Plan to pay and reactivate instantly"
};

async function defaultWhatsappSend({ to, message }) {
  const whatsapp = require("../services/whatsappService");
  return tenantContext.runWithTenant(1, () =>
    whatsapp.sendMessage({ to, message, event: "saas_dunning", userType: "admin" })
  );
}

async function runTenantExpiration({
  query = db.query.bind(db),
  emailSvc = emailService,
  whatsappSend = defaultWhatsappSend,
  skipLock = false,
  now = new Date()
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

    const due = await tenantContext.runUnscoped(() => query(
      `SELECT t.id, t.name, t.slug, t.owner_email, t.owner_phone, t.expires_at, t.plan_name, t.status,
              (SELECT value FROM tenant_settings WHERE tenant_id = t.id AND key = 'support_phone' LIMIT 1) AS support_phone
         FROM tenants t
        WHERE t.is_root = FALSE
          AND t.status IN ('active', 'trial')
          AND t.expires_at <= NOW() + INTERVAL '7 days'
        ORDER BY t.id ASC`
    ));

    for (const tenant of due.rows || []) {
      const stageInfo = billing.dunningStage(tenant.expires_at, now);
      if (!stageInfo) continue;
      const { stage } = stageInfo;
      const periodKey = new Date(tenant.expires_at).toISOString().slice(0, 10);
      const expText = new Date(tenant.expires_at).toLocaleDateString("en-GB", {
        timeZone: "Asia/Dhaka", dateStyle: "medium"
      });
      const text = `Hello,\n\nYour ISP SaaS workspace "${tenant.name}" (${tenant.plan_name}) ${STAGE_TEXT[stage]} (expiry ${expText}).\n\nRenew in Admin -> Billing & Plan: pay online, or Send Money with reference "${tenant.slug}".`;

      // Email (once per stage+period; event insert is the claim).
      try {
        const claim = await tenantContext.runUnscoped(() => billing.recordEvent({ query }, {
          tenantId: tenant.id, eventType: "dunning", stage, channel: "email", periodKey, message: text
        }));
        if (claim) {
          await emailSvc.sendEmail({
            to: tenant.owner_email,
            subject: `Subscription ${stage === "suspend" ? "suspended" : "renewal reminder"}: ${tenant.name} (${expText})`,
            text,
            html: `<p>${text.replace(/\n/g, "<br>")}</p>`
          });
          warned += 1;
        }
      } catch (err) {
        failed += 1;
        console.warn(`[TENANT EXPIRY] Dunning email failed for tenant #${tenant.id}:`, err?.message || err);
      }

      // WhatsApp (best effort, once per stage+period).
      const phone = String(tenant.owner_phone || tenant.support_phone || "").replace(/\D/g, "");
      if (phone.length >= 11) {
        try {
          const claim = await tenantContext.runUnscoped(() => billing.recordEvent({ query }, {
            tenantId: tenant.id, eventType: "dunning", stage, channel: "whatsapp", periodKey, message: text
          }));
          if (claim) await whatsappSend({ to: phone, message: text });
        } catch (err) {
          console.warn(`[TENANT EXPIRY] Dunning WhatsApp failed for tenant #${tenant.id}:`, err?.message || err);
        }
      }

      if (stage === "suspend") {
        const upd = await tenantContext.runUnscoped(() => query(
          "UPDATE tenants SET status = 'suspended', updated_at = NOW() WHERE id = $1 AND status IN ('active','trial') RETURNING id",
          [tenant.id]
        ));
        if (upd.rows?.length) suspended += 1;
      } else {
        await tenantContext.runUnscoped(() => query(
          "UPDATE tenants SET expiry_warned_at = NOW(), updated_at = NOW() WHERE id = $1",
          [tenant.id]
        )).catch(() => {});
      }
    }

    if (suspended > 0) invalidateTenantCache();
    if (warned || suspended || failed) {
      console.log(`[TENANT EXPIRY] dunning warned=${warned} suspended=${suspended} failed=${failed}`);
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

module.exports = { runTenantExpiration, startTenantExpirationCron, STAGE_TEXT };

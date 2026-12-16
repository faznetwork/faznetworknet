"use strict";

const db = require("../db");
const tenantContext = require("../services/tenantContext");
const { isDue, dhakaParts, buildDigestMessage, collectDigestStats, DEFAULT_SECTIONS } = require("../services/dailyDigestService");

const DIGEST_LOCK_KEY = 20261218; // unique advisory lock (see other jobs)
let running = false;

async function sendForTenant(tenantId, deps) {
  const { query, whatsapp, emailOutbox, now } = deps;
  const subs = await query(
    `SELECT s.id, s.user_id, s.channel, s.send_time, s.sections, s.whatsapp_number,
            COALESCE(s.email, u.email) AS email, s.language, s.enabled, s.last_sent_date
       FROM report_subscriptions s
       LEFT JOIN admin_users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
      WHERE s.tenant_id=$1 AND s.enabled=TRUE`,
    [tenantId]
  );
  const due = (subs.rows || []).filter((s) => isDue(s, now));
  if (!due.length) return { sent: 0, skipped: (subs.rows || []).length };
  const stats = await collectDigestStats(query, tenantId);
  const { date } = dhakaParts(now);
  let sent = 0;
  const sentDestinations = new Set();
  for (const sub of due) {
    const destinations = [];
    if ((sub.channel === "whatsapp" || sub.channel === "both") && sub.whatsapp_number) destinations.push("whatsapp:" + String(sub.whatsapp_number).replace(/\D/g, ""));
    if ((sub.channel === "email" || sub.channel === "both") && sub.email) destinations.push("email:" + String(sub.email).toLowerCase());
    if (destinations.length && destinations.every((d) => sentDestinations.has(d))) continue;
    // Atomic claim re-checking enabled=TRUE at send time: toggling OFF
    // between the SELECT and the send (or a duplicate enabled row for the
    // same destination) can never produce a message.
    const claim = await query(
      `UPDATE report_subscriptions SET last_sent_date=$3::date, updated_at=NOW()
        WHERE tenant_id=$1 AND id=$2 AND enabled=TRUE
          AND (last_sent_date IS NULL OR last_sent_date < $3::date)
        RETURNING id`,
      [tenantId, sub.id, date]
    );
    if (!claim.rows || !claim.rows.length) continue;
    const sections = { ...DEFAULT_SECTIONS, ...(sub.sections || {}) };
    const message = buildDigestMessage(stats, sections, sub.language || "bn");
    let delivered = false;
    if ((sub.channel === "whatsapp" || sub.channel === "both") && sub.whatsapp_number) {
      try {
        const result = await whatsapp.sendMessage({ to: sub.whatsapp_number, message, event: "daily_owner_digest" });
        if (result?.success) delivered = true;
      } catch (e) { console.warn(`[DIGEST] WhatsApp failed tenant=${tenantId}:`, e.message); }
    }
    if ((sub.channel === "email" || sub.channel === "both") && sub.email) {
      try {
        await emailOutbox.enqueueEmail({
          event: "daily_owner_digest", to: sub.email,
          subject: sub.language === "en" ? "Daily Report" : "দৈনিক রিপোর্ট",
          text: message, html: `<pre style="font-family:sans-serif">${message.replace(/</g, "&lt;")}</pre>`,
          idempotencyKey: `daily-digest:${tenantId}:${sub.id}:${date}`
        });
        delivered = true;
      } catch (e) { console.warn(`[DIGEST] Email failed tenant=${tenantId}:`, e.message); }
    }
    if (delivered) {
      destinations.forEach((d) => sentDestinations.add(d));
      sent += 1;
    } else {
      // Release the claim so a transient WhatsApp/email failure retries.
      await query(
        "UPDATE report_subscriptions SET last_sent_date=$3::date, updated_at=NOW() WHERE tenant_id=$1 AND id=$2 AND enabled=TRUE",
        [tenantId, sub.id, sub.last_sent_date ? String(sub.last_sent_date).slice(0, 10) : null]
      ).catch(() => {});
    }
  }
  return { sent, skipped: (subs.rows || []).length - due.length };
}

async function runDailyOwnerDigest(options = {}) {
  if (running) return { skipped: true };
  running = true;
  const query = options.query || db.query.bind(db);
  const deps = {
    query,
    whatsapp: options.whatsapp || require("../services/whatsappService"),
    emailOutbox: options.emailOutbox || require("../services/emailOutboxService"),
    now: options.now instanceof Date ? options.now : new Date()
  };
  const forEach = options.forEachActiveTenant || tenantContext.forEachActiveTenant;
  let lockClient = null, lockHeld = false;
  try {
    if (!options.skipLock && typeof db.getPool === "function") {
      try {
        lockClient = await db.getPool().connect();
        const lockRes = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [DIGEST_LOCK_KEY]);
        lockHeld = lockRes.rows?.[0]?.locked === true;
        if (!lockHeld) return { skipped: true, reason: "lock-held" };
      } catch (e) { console.warn("[DIGEST] Advisory lock unavailable:", e.message); }
    }
    const results = await forEach((tenantId) => sendForTenant(tenantId, deps));
    const sent = (results || []).reduce((sum, r) => sum + (r.ok ? Number(r.value?.sent || 0) : 0), 0);
    if (sent) console.log(`[DIGEST] sent=${sent}`);
    return { sent, tenants: (results || []).length };
  } catch (e) {
    console.error("[DIGEST] Job failed:", e.message);
    return { sent: 0, error: e.message };
  } finally {
    running = false;
    if (lockClient) {
      try { if (lockHeld) await lockClient.query("SELECT pg_advisory_unlock($1)", [DIGEST_LOCK_KEY]); } catch (_) {}
      lockClient.release();
    }
  }
}

function startDailyOwnerDigest() {
  if (process.env.NODE_ENV === "test") return null;
  // Check every 5 minutes; isDue() gates on each subscription's Dhaka time.
  return setInterval(
    () => runDailyOwnerDigest().catch((e) => console.error("[DIGEST] Scheduled run failed:", e.message)),
    5 * 60 * 1000
  );
}

module.exports = { runDailyOwnerDigest, startDailyOwnerDigest, sendForTenant, DIGEST_LOCK_KEY };

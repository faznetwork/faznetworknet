"use strict";

const db = require("../db");
const tenantContext = require("../services/tenantContext");
const { validateSubscription, DEFAULT_SECTIONS, collectDigestStats, buildDigestPreview } = require("../services/dailyDigestService");

const COLUMNS = "id, tenant_id, user_id, channel, send_time, sections, whatsapp_number, email, language, enabled, last_sent_date";

function shape(row, fallbackEmail) {
  if (!row) {
    return { channel: "both", sendTime: "08:00", sections: { ...DEFAULT_SECTIONS }, whatsappNumber: "", email: fallbackEmail || "", language: "bn", enabled: false, lastSentDate: null };
  }
  return {
    id: row.id, channel: row.channel, sendTime: String(row.send_time || "08:00").slice(0, 5),
    sections: { ...DEFAULT_SECTIONS, ...(row.sections || {}) },
    // Existing row: a cleared email stays cleared. The admin-account fallback
    // only prefills when there is no subscription row yet (above), otherwise
    // F5 reload would silently revert a deliberately emptied email.
    whatsappNumber: row.whatsapp_number || "", email: row.email || "",
    language: row.language || "bn", enabled: Boolean(row.enabled),
    lastSentDate: row.last_sent_date ? String(row.last_sent_date).slice(0, 10) : null
  };
}

async function getSubscription(req, res) {
  try {
    const tenantId = tenantContext.getCurrentTenantId();
    const userId = req.session?.userId || null;
    const result = await db.query(
      `SELECT ${COLUMNS} FROM report_subscriptions WHERE tenant_id=$1 AND user_id IS NOT DISTINCT FROM $2 LIMIT 1`,
      [tenantId, userId]
    );
    let fallbackEmail = "";
    if (userId) {
      const user = await db.query("SELECT email FROM admin_users WHERE tenant_id=$1 AND id=$2 LIMIT 1", [tenantId, userId]).catch(() => ({ rows: [] }));
      fallbackEmail = user.rows[0]?.email || "";
    }
    res.json({ success: true, subscription: shape(result.rows[0], fallbackEmail) });
  } catch (e) {
    console.error("[Digest:get]", e);
    res.status(500).json({ success: false, message: "Unable to load daily digest settings." });
  }
}

async function updateSubscription(req, res) {
  try {
    const tenantId = tenantContext.getCurrentTenantId();
    const userId = req.session?.userId || null;
    const value = validateSubscription(req.body || {});
    const result = await db.query(
      `INSERT INTO report_subscriptions
         (tenant_id, user_id, channel, send_time, sections, whatsapp_number, email, language, enabled, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,NOW(),NOW())
       ON CONFLICT (tenant_id, COALESCE(user_id, 0)) DO UPDATE SET
         channel=EXCLUDED.channel, send_time=EXCLUDED.send_time, sections=EXCLUDED.sections,
         whatsapp_number=EXCLUDED.whatsapp_number, email=EXCLUDED.email, language=EXCLUDED.language,
         enabled=EXCLUDED.enabled, updated_at=NOW()
       RETURNING ${COLUMNS}`,
      [tenantId, userId, value.channel, value.sendTime, JSON.stringify(value.sections),
       value.whatsappNumber, value.email, value.language, value.enabled]
    );
    if (!value.enabled) {
      // Owner toggle OFF must mean zero sends for the whole tenant: legacy
      // duplicate rows (NULL user_id + per-admin rows) would otherwise keep
      // sending from an enabled row the UI never shows.
      await db.query(
        "UPDATE report_subscriptions SET enabled=FALSE, updated_at=NOW() WHERE tenant_id=$1 AND enabled=TRUE",
        [tenantId]
      );
    }
    res.json({ success: true, subscription: shape(result.rows[0]) });
  } catch (e) {
    if (e.statusCode === 400) return res.status(400).json({ success: false, message: e.message });
    console.error("[Digest:update]", e);
    res.status(500).json({ success: false, message: "Unable to save daily digest settings." });
  }
}

// Read-only preview: tenant-scoped stats + bn/en message, never sends.
async function previewForTenant(tenantId, userId, query = db.query.bind(db)) {
  const result = await query(
    `SELECT ${COLUMNS} FROM report_subscriptions WHERE tenant_id=$1 AND user_id IS NOT DISTINCT FROM $2 LIMIT 1`,
    [tenantId, userId]
  );
  const sub = shape(result.rows[0]);
  const stats = await collectDigestStats(query, tenantId);
  return buildDigestPreview(stats, sub.sections, sub.language);
}

async function getPreview(req, res) {
  try {
    const tenantId = tenantContext.getCurrentTenantId();
    const userId = req.session?.userId || null;
    const preview = await previewForTenant(tenantId, userId);
    res.json({ success: true, preview });
  } catch (e) {
    console.error("[Digest:preview]", e);
    res.status(500).json({ success: false, message: "Unable to build daily digest preview." });
  }
}

module.exports = { getSubscription, updateSubscription, getPreview, previewForTenant, shape };

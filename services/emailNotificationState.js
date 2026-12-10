"use strict";

const db = require("../db");
const tenantContext = require("./tenantContext");

async function isEnabled(client = null) {
  const query = client ? client.query.bind(client) : db.query.bind(db);
  const tenantId = tenantContext.getCurrentTenantId();
  const result = tenantId > 1
    ? await query("SELECT value FROM tenant_settings WHERE tenant_id = $1 AND key = $2 LIMIT 1", [tenantId, "notification_channel_email_enabled"])
    : await query("SELECT value FROM app_settings WHERE key = $1 LIMIT 1", ["notification_channel_email_enabled"]);
  const value = String(result.rows?.[0]?.value ?? "false").trim().toLowerCase();
  return value === "true" || value === "1";
}

module.exports = { isEnabled };

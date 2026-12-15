"use strict";

const db = require("../db");
const appSettings = require("./appSettings");

const OFFLINE_STATUSES = new Set(["offline", "los", "power_off"]);

function parseList(raw) {
  return [...new Set(
    String(raw || "")
      .split(/[,\n;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  )];
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatDhakaTime(date = new Date()) {
  try {
    return date.toLocaleString("en-GB", {
      timeZone: "Asia/Dhaka",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true
    }) + " (Asia/Dhaka)";
  } catch (_) {
    return date.toISOString();
  }
}

function summarizeAffectedCustomers(offlineRows, limit = 5) {
  const seen = new Set();
  const names = [];
  for (const row of offlineRows) {
    const label = row.customer_name
      ? (row.customer_username ? `${row.customer_name} (${row.customer_username})` : row.customer_name)
      : (row.customer_username || null);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    names.push(label);
  }
  if (!names.length) return "No bound customers linked yet";
  if (names.length <= limit) return names.join(", ");
  return `${names.slice(0, limit).join(", ")} +${names.length - limit} more`;
}

function buildScopeGroups(rows) {
  const groups = new Map();
  const add = (scopeType, rawKey, row) => {
    const scopeKey = String(rawKey || "").trim();
    if (!scopeKey) return;
    const mapKey = `${scopeType}:${scopeKey}`;
    let entry = groups.get(mapKey);
    if (!entry) {
      entry = { scopeType, scopeKey, totalCount: 0, offlineRows: [] };
      groups.set(mapKey, entry);
    }
    entry.totalCount += 1;
    if (OFFLINE_STATUSES.has(String(row.status || "").toLowerCase())) {
      entry.offlineRows.push(row);
    }
  };
  for (const row of rows || []) {
    add("pon", row.pon_port, row);
    if (row.splitter_label && String(row.splitter_label).trim()) {
      add("splitter", row.splitter_label, row);
    }
  }
  return groups;
}

function buildAlertMessages({ kind, companyName, oltName, oltLocation, scopeType, scopeKey, offlineCount, totalCount, affectedSummary, timestamp }) {
  const scopeLabel = scopeType === "splitter" ? `Splitter / TJ Box: ${scopeKey}` : `PON Port: ${scopeKey}`;
  const locPart = oltLocation ? ` (${oltLocation})` : "";
  const isRecovery = kind === "recovery";
  const isWorsening = kind === "worsening";
  const subject = isRecovery
    ? `[RECOVERED] ${companyName} Fiber Outage Resolved — ${oltName} / ${scopeKey}`
    : `[FIBER OUTAGE${isWorsening ? " WORSENING" : ""}] ${companyName} — ${oltName} / ${scopeKey} (${offlineCount}/${totalCount} ONUs offline)`;

  const textLines = isRecovery
    ? [
        `✅ FIBER OUTAGE RECOVERED — ${companyName}`,
        `OLT: ${oltName}${locPart}`,
        scopeLabel,
        `Status: Recovered (${offlineCount}/${totalCount} ONUs currently offline)`,
        `Time: ${timestamp}`
      ]
    : [
        `🚨 ${isWorsening ? "FIBER OUTAGE WORSENING" : "BULK FIBER OUTAGE ALERT"} — ${companyName}`,
        `OLT: ${oltName}${locPart}`,
        scopeLabel,
        `Offline ONUs: ${offlineCount} / ${totalCount}`,
        `Affected Customers: ${affectedSummary}`,
        `Time: ${timestamp}`
      ];

  const badgeBg = isRecovery ? "#dcfce7" : "#fee2e2";
  const badgeColor = isRecovery ? "#166534" : "#991b1b";
  const badgeText = isRecovery ? "FIBER OUTAGE RECOVERED" : (isWorsening ? "FIBER OUTAGE WORSENING" : "BULK FIBER OUTAGE ALERT");

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:20px;border:1px solid #e2e8f0;border-radius:12px;background:#ffffff;color:#0f172a">
      <div style="display:inline-block;padding:4px 10px;border-radius:999px;background:${badgeBg};color:${badgeColor};font-weight:700;font-size:12px;margin-bottom:12px">${badgeText}</div>
      <h2 style="margin:0 0 12px 0;font-size:18px;color:#0f172a">${escapeHtml(companyName)} — ${escapeHtml(oltName)}</h2>
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        <tr><td style="padding:6px 0;color:#475569;width:150px">OLT / Location</td><td style="padding:6px 0;font-weight:600">${escapeHtml(oltName)}${escapeHtml(locPart)}</td></tr>
        <tr><td style="padding:6px 0;color:#475569">${scopeType === "splitter" ? "Splitter / TJ Box" : "PON Port"}</td><td style="padding:6px 0;font-weight:600">${escapeHtml(scopeKey)}</td></tr>
        <tr><td style="padding:6px 0;color:#475569">Offline ONUs</td><td style="padding:6px 0;font-weight:700;color:${badgeColor}">${offlineCount} / ${totalCount}</td></tr>
        ${isRecovery ? "" : `<tr><td style="padding:6px 0;color:#475569;vertical-align:top">Affected Customers</td><td style="padding:6px 0">${escapeHtml(affectedSummary)}</td></tr>`}
        <tr><td style="padding:6px 0;color:#475569">Timestamp</td><td style="padding:6px 0">${escapeHtml(timestamp)}</td></tr>
      </table>
    </div>`;

  return { subject, text: textLines.join("\n"), html };
}

async function dispatchOutageNotification(payload, settings, deps = {}) {
  const whatsappService = deps.whatsappService || require("./whatsappService");
  const emailService = deps.emailService || require("./emailService");
  const smsService = deps.smsService || require("./smsService");

  const configuredPhones = parseList(settings.olt_outage_alert_phones);
  const phones = configuredPhones.length
    ? configuredPhones
    : parseList(settings.whatsapp_number || settings.support_phone || "");

  const tenantContext = require("./tenantContext");
  const configuredEmails = parseList(settings.olt_outage_alert_emails);
  // P2-23: alert emails must be explicitly configured (olt_outage_alert_emails,
  // or ADMIN_ALERT_EMAIL on root). Never fall back to email_from_address:
  // that is the sender, often a noreply, so the alert would silently go nowhere.
  const emails = configuredEmails.length
    ? configuredEmails
    : parseList(tenantContext.isRootTenant() ? process.env.ADMIN_ALERT_EMAIL : "");
  if (!emails.length) {
    console.warn("[OLT Outage] No outage alert email is configured for this tenant; email alerts are skipped.");
  }

  const { subject, text, html } = buildAlertMessages({
    ...payload,
    companyName: require("./tenantBrand").fallbackCompanyName(settings.company_name),
    timestamp: formatDhakaTime(payload.now || new Date())
  });

  const eventKey = payload.kind === "recovery" ? "olt_outage_recovered" : "olt_outage_alert";
  const delivery = { whatsapp: 0, email: 0, sms: 0, errors: [] };

  const waEnabled = appSettings.bool(settings.whatsapp_enabled) || appSettings.bool(settings.notification_channel_whatsapp_enabled);
  if (waEnabled && phones.length) {
    for (const phone of phones) {
      try {
        const waResult = await whatsappService.sendMessage({ to: phone, message: text, event: eventKey });
        // sendMessage returns {skipped:true} (not a throw) when this tenant
        // has not linked WhatsApp — a skipped alert must not count as delivered.
        if (waResult && waResult.success !== false) delivery.whatsapp += 1;
        else delivery.errors.push(`whatsapp(${phone}): ${waResult?.reason || "WhatsApp message was not sent."}`);
      } catch (err) {
        delivery.errors.push(`whatsapp(${phone}): ${err.message}`);
      }
    }
  }

  const emailEnabled = appSettings.bool(settings.notification_channel_email_enabled) || configuredEmails.length > 0;
  if (emailEnabled && emails.length) {
    for (const email of emails) {
      try {
        await emailService.sendEmail({ to: email, subject, text, html, event: eventKey });
        delivery.email += 1;
      } catch (err) {
        delivery.errors.push(`email(${email}): ${err.message}`);
      }
    }
  }

  const smsMode = String(settings.sms_provider_mode || settings.sms_gateway_mode || "disabled").toLowerCase();
  const smsEnabled = smsMode !== "disabled" && appSettings.bool(settings.notification_channel_sms_enabled);
  if (smsEnabled && phones.length) {
    for (const phone of phones) {
      try {
        await smsService.sendSms({ to: phone, message: text, event: eventKey, settings });
        delivery.sms += 1;
      } catch (err) {
        delivery.errors.push(`sms(${phone}): ${err.message}`);
      }
    }
  }

  return delivery;
}

async function evaluateOltOutages(oltDeviceId, options = {}) {
  const query = options.query || db.query.bind(db);
  const now = options.now instanceof Date ? options.now : new Date();
  const settings = options.settings || await appSettings.getAllSettings();
  const dispatch = options.dispatch || ((payload) => dispatchOutageNotification(payload, settings, options.deps));

  if (!appSettings.bool(settings.olt_outage_alert_enabled)) {
    return { evaluated: false, skipped: "disabled", triggered: [], recovered: [] };
  }

  const minOfflineCount = Math.max(2, Number.parseInt(settings.olt_outage_min_offline_count || "3", 10) || 3);
  const cooldownMinutes = Math.max(1, Number.parseInt(settings.olt_outage_cooldown_minutes || "30", 10) || 30);
  const cooldownMs = cooldownMinutes * 60 * 1000;

  const deviceRes = await query(
    "SELECT id, name, location, management_ip FROM network_devices WHERE id=$1 LIMIT 1",
    [oltDeviceId]
  );
  const device = deviceRes.rows?.[0];
  if (!device) return { evaluated: false, skipped: "device_not_found", triggered: [], recovered: [] };

  const invRes = await query(
    `SELECT i.id, i.onu_id, i.pon_port, i.splitter_label, i.status, i.onu_mac,
            c.full_name AS customer_name, c.username AS customer_username
       FROM olt_onu_inventory i
       LEFT JOIN customers c
         ON (i.onu_mac IS NOT NULL AND LOWER(COALESCE(c.onu_mac, '')) = LOWER(i.onu_mac::text))
         OR (i.onu_serial IS NOT NULL AND c.onu_serial IS NOT NULL AND LOWER(c.onu_serial) = LOWER(i.onu_serial))
      WHERE i.olt_device_id = $1`,
    [oltDeviceId]
  );
  const rows = invRes.rows || [];
  if (!rows.length) {
    return { evaluated: false, skipped: "empty_inventory", triggered: [], recovered: [] };
  }
  const hasKnownStatus = rows.some((r) => String(r.status || "").toLowerCase() !== "unknown");
  if (!hasKnownStatus) {
    return { evaluated: false, skipped: "uninitialized_statuses", triggered: [], recovered: [] };
  }

  const groups = buildScopeGroups(rows);
  const activeRes = await query(
    `SELECT id, scope_type, scope_key, offline_count, total_count, last_alerted_at, created_at
       FROM olt_outage_events
      WHERE olt_device_id = $1 AND status = 'active'`,
    [oltDeviceId]
  );
  const activeByKey = new Map(
    (activeRes.rows || []).map((row) => [`${row.scope_type}:${row.scope_key}`, row])
  );

  const triggered = [];
  const recovered = [];
  const seenKeys = new Set();

  for (const [mapKey, group] of groups.entries()) {
    seenKeys.add(mapKey);
    const offlineCount = group.offlineRows.length;
    const totalCount = group.totalCount;
    const existing = activeByKey.get(mapKey);

    if (offlineCount >= minOfflineCount) {
      const affectedSummary = summarizeAffectedCustomers(group.offlineRows);
      if (!existing) {
        const ins = await query(
          `INSERT INTO olt_outage_events
             (olt_device_id, scope_type, scope_key, status, offline_count, total_count, affected_customers_summary, last_alerted_at, created_at, updated_at)
           VALUES ($1, $2, $3, 'active', $4, $5, $6, $7, $7, $7)
           RETURNING id`,
          [oltDeviceId, group.scopeType, group.scopeKey, offlineCount, totalCount, affectedSummary, now]
        );
        const eventId = ins.rows?.[0]?.id || null;
        const delivery = await dispatch({
          kind: "outage",
          eventId,
          oltDeviceId,
          oltName: device.name || `OLT #${oltDeviceId}`,
          oltLocation: device.location || "",
          scopeType: group.scopeType,
          scopeKey: group.scopeKey,
          offlineCount,
          totalCount,
          affectedSummary,
          now
        }).catch((err) => ({ errors: [err.message] }));
        triggered.push({ id: eventId, scopeType: group.scopeType, scopeKey: group.scopeKey, offlineCount, totalCount, kind: "outage", delivery });
      } else {
        const lastAlertMs = existing.last_alerted_at ? new Date(existing.last_alerted_at).getTime() : 0;
        const cooldownElapsed = !lastAlertMs || (now.getTime() - lastAlertMs >= cooldownMs);
        const worsened = offlineCount > Number(existing.offline_count || 0);
        if (cooldownElapsed && worsened) {
          await query(
            `UPDATE olt_outage_events
                SET offline_count=$1, total_count=$2, affected_customers_summary=$3, last_alerted_at=$4, updated_at=$4
              WHERE id=$5`,
            [offlineCount, totalCount, affectedSummary, now, existing.id]
          );
          const delivery = await dispatch({
            kind: "worsening",
            eventId: existing.id,
            oltDeviceId,
            oltName: device.name || `OLT #${oltDeviceId}`,
            oltLocation: device.location || "",
            scopeType: group.scopeType,
            scopeKey: group.scopeKey,
            offlineCount,
            totalCount,
            affectedSummary,
            now
          }).catch((err) => ({ errors: [err.message] }));
          triggered.push({ id: existing.id, scopeType: group.scopeType, scopeKey: group.scopeKey, offlineCount, totalCount, kind: "worsening", delivery });
        } else {
          await query(
            `UPDATE olt_outage_events
                SET offline_count=$1, total_count=$2, affected_customers_summary=$3, updated_at=$4
              WHERE id=$5`,
            [offlineCount, totalCount, affectedSummary, now, existing.id]
          );
        }
      }
    } else if (existing) {
      await query(
        `UPDATE olt_outage_events
            SET status='resolved', offline_count=$1, total_count=$2, resolved_at=$3, updated_at=$3
          WHERE id=$4`,
        [offlineCount, totalCount, now, existing.id]
      );
      const delivery = await dispatch({
        kind: "recovery",
        eventId: existing.id,
        oltDeviceId,
        oltName: device.name || `OLT #${oltDeviceId}`,
        oltLocation: device.location || "",
        scopeType: group.scopeType,
        scopeKey: group.scopeKey,
        offlineCount,
        totalCount,
        affectedSummary: "",
        now
      }).catch((err) => ({ errors: [err.message] }));
      recovered.push({ id: existing.id, scopeType: group.scopeType, scopeKey: group.scopeKey, offlineCount, totalCount, delivery });
    }
  }

  // Resolve any previously active scopes that disappeared from the fresh inventory.
  for (const [mapKey, existing] of activeByKey.entries()) {
    if (seenKeys.has(mapKey)) continue;
    await query(
      `UPDATE olt_outage_events
          SET status='resolved', offline_count=0, resolved_at=$1, updated_at=$1
        WHERE id=$2`,
      [now, existing.id]
    );
    const delivery = await dispatch({
      kind: "recovery",
      eventId: existing.id,
      oltDeviceId,
      oltName: device.name || `OLT #${oltDeviceId}`,
      oltLocation: device.location || "",
      scopeType: existing.scope_type,
      scopeKey: existing.scope_key,
      offlineCount: 0,
      totalCount: Number(existing.total_count || 0),
      affectedSummary: "",
      now
    }).catch((err) => ({ errors: [err.message] }));
    recovered.push({ id: existing.id, scopeType: existing.scope_type, scopeKey: existing.scope_key, offlineCount: 0, totalCount: Number(existing.total_count || 0), delivery });
  }

  return { evaluated: true, triggered, recovered };
}

async function listOutageEvents({ limit = 20 } = {}) {
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const [activeRes, recentRes, settings] = await Promise.all([
    db.query(
      `SELECT e.id, e.olt_device_id, d.name AS olt_name, d.location AS olt_location,
              e.scope_type, e.scope_key, e.status, e.offline_count, e.total_count,
              e.affected_customers_summary, e.last_alerted_at, e.resolved_at, e.created_at, e.updated_at
         FROM olt_outage_events e
         JOIN network_devices d ON d.id = e.olt_device_id
        WHERE e.status = 'active'
        ORDER BY e.created_at DESC`
    ),
    db.query(
      `SELECT e.id, e.olt_device_id, d.name AS olt_name, d.location AS olt_location,
              e.scope_type, e.scope_key, e.status, e.offline_count, e.total_count,
              e.affected_customers_summary, e.last_alerted_at, e.resolved_at, e.created_at, e.updated_at
         FROM olt_outage_events e
         JOIN network_devices d ON d.id = e.olt_device_id
        WHERE e.status = 'resolved'
        ORDER BY COALESCE(e.resolved_at, e.updated_at) DESC
        LIMIT $1`,
      [safeLimit]
    ),
    appSettings.getAllSettings()
  ]);

  return {
    active: activeRes.rows || [],
    recent: recentRes.rows || [],
    config: {
      enabled: appSettings.bool(settings.olt_outage_alert_enabled),
      minOfflineCount: Math.max(2, Number.parseInt(settings.olt_outage_min_offline_count || "3", 10) || 3),
      cooldownMinutes: Math.max(1, Number.parseInt(settings.olt_outage_cooldown_minutes || "30", 10) || 30)
    }
  };
}

async function resolveOutageEvent(id) {
  const numId = Number.parseInt(String(id), 10);
  if (!Number.isSafeInteger(numId) || numId < 1) return null;
  const res = await db.query(
    `UPDATE olt_outage_events
        SET status='resolved', resolved_at=NOW(), updated_at=NOW()
      WHERE id=$1
      RETURNING id, olt_device_id, scope_type, scope_key, status, resolved_at`,
    [numId]
  );
  return res.rows?.[0] || null;
}

module.exports = {
  evaluateOltOutages,
  listOutageEvents,
  resolveOutageEvent,
  dispatchOutageNotification,
  buildScopeGroups,
  summarizeAffectedCustomers,
  buildAlertMessages,
  parseList
};

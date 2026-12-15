"use strict";

const appSettings = require("./appSettings");
const { parseList } = require("./oltOutageService");

const HYSTERESIS_PCT = 5;
const alertState = new Map();

function resetAlertState() {
  alertState.clear();
}

function parseLinkSpeedBps(rawSpeed) {
  const s = String(rawSpeed || "").trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(g|m|k)?(?:bps)?/);
  if (!m) return 1_000_000_000; // Default 1 Gbps for modern MikroTik ether/sfp ports
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return 1_000_000_000;
  if (m[2] === "g") return val * 1_000_000_000;
  if (m[2] === "m") return val * 1_000_000;
  if (m[2] === "k") return val * 1_000;
  return val;
}

function extractMetrics(snapshotData = {}) {
  const res = snapshotData.resources || {};
  const cpuPct = Number(res.cpuLoad ?? res["cpu-load"] ?? res.cpu ?? NaN);
  const totalMem = Number(res.totalMemory ?? res["total-memory"] ?? 0);
  const freeMem = Number(res.freeMemory ?? res["free-memory"] ?? 0);
  const ramPct = totalMem > 0 ? Number((((totalMem - freeMem) / totalMem) * 100).toFixed(1)) : NaN;

  let wanPct = NaN;
  let wanInterface = null;
  let wanMbps = 0;
  const interfaces = Array.isArray(snapshotData.interfaces) ? snapshotData.interfaces : [];
  const traffic = snapshotData.trafficByInterface || {};
  const ifaceByName = new Map(interfaces.map((i) => [String(i.name || ""), i]));

  for (const [name, t] of Object.entries(traffic)) {
    if (!t) continue;
    const rxBps = Number(t.rxBitsPerSecond ?? t["rx-bits-per-second"] ?? 0);
    const txBps = Number(t.txBitsPerSecond ?? t["tx-bits-per-second"] ?? 0);
    const peakBps = Math.max(rxBps, txBps);
    if (!Number.isFinite(peakBps) || peakBps <= 0) continue;
    const iface = ifaceByName.get(name) || {};
    const capacityBps = parseLinkSpeedBps(iface.speed || iface["link-speed"] || iface.maxSpeed);
    const pct = Number(((peakBps / capacityBps) * 100).toFixed(1));
    if (!Number.isFinite(wanPct) || pct > wanPct) {
      wanPct = pct;
      wanInterface = name;
      wanMbps = Number((peakBps / 1_000_000).toFixed(1));
    }
  }

  return {
    routerName: String(snapshotData.identity?.identity || snapshotData.identity?.name || snapshotData.routerName || "Core MikroTik"),
    cpuPct: Number.isFinite(cpuPct) ? cpuPct : null,
    ramPct: Number.isFinite(ramPct) ? ramPct : null,
    wanPct: Number.isFinite(wanPct) ? wanPct : null,
    wanInterface,
    wanMbps
  };
}

async function dispatchRouterAlert({ kind, routerName, metricLabel, valuePct, thresholdPct, detail }, settings, deps = {}) {
  const company = require("./tenantBrand").fallbackCompanyName(settings.company_name);
  const isRecovery = kind === "recovery";
  const subject = isRecovery
    ? `[RECOVERED] ${company} Router Health Normal — ${routerName} (${metricLabel})`
    : `[ROUTER OVERLOAD] ${company} — ${routerName} ${metricLabel} at ${valuePct}% (limit ${thresholdPct}%)`;
  const text = isRecovery
    ? `✅ ROUTER HEALTH RECOVERED — ${company}\nRouter: ${routerName}\nMetric: ${metricLabel} returned to normal (${valuePct}%)\n${detail ? detail + "\n" : ""}Time: ${new Date().toLocaleString("en-GB", { timeZone: "Asia/Dhaka" })}`
    : `🚨 ROUTER OVERLOAD ALERT — ${company}\nRouter: ${routerName}\nMetric: ${metricLabel} reached ${valuePct}% (threshold: ${thresholdPct}%)\n${detail ? detail + "\n" : ""}Time: ${new Date().toLocaleString("en-GB", { timeZone: "Asia/Dhaka" })}`;

  const phones = parseList(settings.olt_outage_alert_phones);
  const targetPhones = phones.length ? phones : parseList(settings.whatsapp_number || settings.support_phone || "");
  const tenantContext = require("./tenantContext");
  const emails = parseList(settings.olt_outage_alert_emails);
  // P2-23: alert emails must be explicitly configured (olt_outage_alert_emails,
  // or ADMIN_ALERT_EMAIL on root). Never fall back to email_from_address:
  // that is the sender, often a noreply, so the alert would silently go nowhere.
  const targetEmails = emails.length ? emails : parseList(tenantContext.isRootTenant() ? process.env.ADMIN_ALERT_EMAIL : "");
  if (!targetEmails.length) {
    console.warn("[Router Health] No outage alert email is configured for this tenant; email alerts are skipped.");
  }
  const delivery = { whatsapp: 0, email: 0 };

  const whatsappService = deps.whatsappService || require("./whatsappService");
  const emailService = deps.emailService || require("./emailService");

  if ((appSettings.bool(settings.whatsapp_enabled) || appSettings.bool(settings.notification_channel_whatsapp_enabled)) && targetPhones.length) {
    for (const phone of targetPhones) {
      try {
        const waResult = await whatsappService.sendMessage({ to: phone, message: text, event: isRecovery ? "router_health_recovered" : "router_health_alert" });
        // sendMessage returns {skipped:true} (not a throw) when this tenant
        // has not linked WhatsApp — a skipped alert must not count as delivered.
        if (waResult && waResult.success !== false) delivery.whatsapp += 1;
      } catch (_) {}
    }
  }
  if ((appSettings.bool(settings.notification_channel_email_enabled) || emails.length > 0) && targetEmails.length) {
    for (const email of targetEmails) {
      try {
        await emailService.sendEmail({ to: email, subject, text, event: isRecovery ? "router_health_recovered" : "router_health_alert" });
        delivery.email += 1;
      } catch (_) {}
    }
  }
  return delivery;
}

async function evaluateRouterHealth(snapshotData, options = {}) {
  const settings = options.settings || await appSettings.getAllSettings();
  if (!appSettings.bool(settings.router_health_alert_enabled)) {
    return { evaluated: false, skipped: "disabled", triggered: [], recovered: [] };
  }
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const cooldownMs = Math.max(1, Number.parseInt(settings.router_health_cooldown_minutes || "30", 10) || 30) * 60 * 1000;
  const thresholds = {
    cpu: Math.min(100, Math.max(50, Number.parseInt(settings.router_cpu_threshold_pct || "85", 10) || 85)),
    ram: Math.min(100, Math.max(50, Number.parseInt(settings.router_ram_threshold_pct || "90", 10) || 90)),
    wan: Math.min(100, Math.max(50, Number.parseInt(settings.router_wan_threshold_pct || "90", 10) || 90))
  };

  const metrics = extractMetrics(snapshotData);
  const dispatch = options.dispatch || ((payload) => dispatchRouterAlert(payload, settings, options.deps));
  const checks = [
    { key: "cpu", label: "CPU Load", value: metrics.cpuPct, threshold: thresholds.cpu, detail: "" },
    { key: "ram", label: "RAM Usage", value: metrics.ramPct, threshold: thresholds.ram, detail: "" },
    { key: "wan", label: "WAN Bandwidth", value: metrics.wanPct, threshold: thresholds.wan, detail: metrics.wanInterface ? `Interface: ${metrics.wanInterface} (${metrics.wanMbps} Mbps)` : "" }
  ];

  const triggered = [];
  const recovered = [];

  for (const c of checks) {
    if (c.value === null || !Number.isFinite(c.value)) continue;
    // Keyed by tenant: two tenants may run routers with the same name, and
    // one tenant's alert cooldown must never silence the other's.
    const tenantKey = Number.isSafeInteger(Number(options.tenantId)) && Number(options.tenantId) > 0
      ? `${Number(options.tenantId)}:`
      : "";
    const stateKey = `${tenantKey}${metrics.routerName}:${c.key}`;
    const prev = alertState.get(stateKey) || { active: false, lastAlertedAt: 0 };

    if (c.value >= c.threshold) {
      const cooldownElapsed = !prev.lastAlertedAt || (nowMs - prev.lastAlertedAt >= cooldownMs);
      if (!prev.active || cooldownElapsed) {
        alertState.set(stateKey, { active: true, lastAlertedAt: nowMs, lastValue: c.value });
        await dispatch({ kind: "overload", routerName: metrics.routerName, metricLabel: c.label, valuePct: c.value, thresholdPct: c.threshold, detail: c.detail }).catch(() => {});
        triggered.push({ metric: c.key, valuePct: c.value, thresholdPct: c.threshold });
      }
    } else if (prev.active && c.value <= (c.threshold - HYSTERESIS_PCT)) {
      alertState.set(stateKey, { active: false, lastAlertedAt: prev.lastAlertedAt, lastValue: c.value });
      await dispatch({ kind: "recovery", routerName: metrics.routerName, metricLabel: c.label, valuePct: c.value, thresholdPct: c.threshold, detail: c.detail }).catch(() => {});
      recovered.push({ metric: c.key, valuePct: c.value });
    }
  }

  return { evaluated: true, metrics, triggered, recovered };
}

module.exports = {
  evaluateRouterHealth,
  extractMetrics,
  parseLinkSpeedBps,
  resetAlertState
};

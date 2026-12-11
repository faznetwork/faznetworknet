"use strict";

// P2-23: outage / router-health alert emails must go to an explicitly
// configured alert address (olt_outage_alert_emails, or ADMIN_ALERT_EMAIL on
// root). Falling back to email_from_address — the sender, often a noreply —
// would silently send the alert nowhere.
const test = require("node:test");
const assert = require("node:assert/strict");
const tenantContext = require("../services/tenantContext");
const oltOutageService = require("../services/oltOutageService");
const routerHealthService = require("../services/routerHealthAlertService");

test("OLT outage alert never emails the tenant sender address when no alert email is configured", async () => {
  const prevAdminAlert = process.env.ADMIN_ALERT_EMAIL;
  delete process.env.ADMIN_ALERT_EMAIL;
  try {
    const sent = [];
    const settings = {
      company_name: "Riding ISP",
      email_from_address: "noreply@ridingisp.example",
      olt_outage_alert_emails: "",
      olt_outage_alert_phones: "",
      whatsapp_number: "",
      support_phone: "",
      whatsapp_enabled: "false",
      notification_channel_whatsapp_enabled: "false",
      notification_channel_email_enabled: "true",
      notification_channel_sms_enabled: "false",
      sms_provider_mode: "disabled"
    };
    const deps = {
      emailService: { async sendEmail(msg) { sent.push(msg); return { success: true }; } },
      whatsappService: { async sendMessage() { return { success: true }; } },
      smsService: { async sendSms() { return { success: true }; } }
    };
    const delivery = await tenantContext.runWithTenant(2, () =>
      oltOutageService.dispatchOutageNotification(
        { kind: "outage", oltName: "OLT-1", scopeType: "pon", scopeKey: "EPON0/1", offlineCount: 3, totalCount: 10, affectedSummary: "3 customers", now: new Date() },
        settings,
        deps
      )
    );
    assert.equal(delivery.email, 0);
    assert.equal(sent.length, 0, "no email may go to the sender address");
  } finally {
    if (prevAdminAlert === undefined) delete process.env.ADMIN_ALERT_EMAIL;
    else process.env.ADMIN_ALERT_EMAIL = prevAdminAlert;
  }
});

test("router health alert never emails the tenant sender address when no alert email is configured", async () => {
  const prevAdminAlert = process.env.ADMIN_ALERT_EMAIL;
  delete process.env.ADMIN_ALERT_EMAIL;
  try {
    routerHealthService.resetAlertState();
    const sent = [];
    const settings = {
      company_name: "Riding ISP",
      router_health_alert_enabled: "true",
      router_cpu_threshold_pct: "85",
      router_ram_threshold_pct: "90",
      router_wan_threshold_pct: "90",
      router_health_cooldown_minutes: "30",
      email_from_address: "noreply@ridingisp.example",
      olt_outage_alert_emails: "",
      olt_outage_alert_phones: "",
      whatsapp_number: "",
      support_phone: "",
      whatsapp_enabled: "false",
      notification_channel_whatsapp_enabled: "false",
      notification_channel_email_enabled: "true"
    };
    const result = await tenantContext.runWithTenant(2, () =>
      routerHealthService.evaluateRouterHealth(
        { routerName: "Main-Router", resources: { cpuLoad: 95, totalMemory: 1000, freeMemory: 500 } },
        {
          settings,
          tenantId: 2,
          deps: {
            emailService: { async sendEmail(msg) { sent.push(msg); return { success: true }; } },
            whatsappService: { async sendMessage() { return { success: true }; } }
          }
        }
      )
    );
    assert.equal(result.triggered.length, 1, "CPU overload must trigger");
    assert.equal(sent.length, 0, "no email may go to the sender address");
  } finally {
    routerHealthService.resetAlertState();
    if (prevAdminAlert === undefined) delete process.env.ADMIN_ALERT_EMAIL;
    else process.env.ADMIN_ALERT_EMAIL = prevAdminAlert;
  }
});

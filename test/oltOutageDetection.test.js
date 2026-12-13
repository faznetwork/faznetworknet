"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateOltOutages } = require("../services/oltOutageService");

function makeSettings(overrides = {}) {
  return {
    company_name: "FAZ NETWORK",
    olt_outage_alert_enabled: "true",
    olt_outage_min_offline_count: "3",
    olt_outage_cooldown_minutes: "30",
    olt_outage_alert_phones: "01711000001",
    olt_outage_alert_emails: "noc@faznetwork.com",
    whatsapp_enabled: "true",
    notification_channel_whatsapp_enabled: "true",
    notification_channel_email_enabled: "true",
    notification_channel_sms_enabled: "false",
    sms_provider_mode: "disabled",
    ...overrides
  };
}

function makeMockQuery({ device, inventory, activeEvents = [] }) {
  const inserted = [];
  const updated = [];
  let nextId = 100;
  const query = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes("FROM network_devices")) return { rows: device ? [device] : [] };
    if (s.includes("FROM olt_onu_inventory")) return { rows: inventory };
    if (s.includes("FROM olt_outage_events")) return { rows: activeEvents };
    if (s.includes("INSERT INTO olt_outage_events")) {
      const id = ++nextId;
      inserted.push({ id, params });
      return { rows: [{ id }] };
    }
    if (s.includes("UPDATE olt_outage_events")) {
      updated.push({ sql: s, params });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [] };
  };
  return { query, inserted, updated };
}

test("triggers PON outage alert when >= 3 ONUs go offline and includes affected customers", async () => {
  const inventory = [
    { id: 1, onu_id: "EPON0/1:1", pon_port: "EPON0/1", splitter_label: null, status: "offline", customer_name: "Rahim", customer_username: "10001" },
    { id: 2, onu_id: "EPON0/1:2", pon_port: "EPON0/1", splitter_label: null, status: "los", customer_name: "Karim", customer_username: "10002" },
    { id: 3, onu_id: "EPON0/1:3", pon_port: "EPON0/1", splitter_label: null, status: "power_off", customer_name: "Jamal", customer_username: "10003" },
    { id: 4, onu_id: "EPON0/1:4", pon_port: "EPON0/1", splitter_label: null, status: "online", customer_name: "Salma", customer_username: "10004" }
  ];
  const { query, inserted } = makeMockQuery({
    device: { id: 11, name: "V-SOL-Main", location: "Atwari POP" },
    inventory
  });
  const alerts = [];
  const res = await evaluateOltOutages(11, {
    query,
    settings: makeSettings(),
    dispatch: async (payload) => { alerts.push(payload); return { whatsapp: 1, email: 1 }; }
  });

  assert.equal(res.evaluated, true);
  assert.equal(inserted.length, 1);
  assert.equal(res.triggered.length, 1);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, "outage");
  assert.equal(alerts[0].scopeType, "pon");
  assert.equal(alerts[0].scopeKey, "EPON0/1");
  assert.equal(alerts[0].offlineCount, 3);
  assert.equal(alerts[0].totalCount, 4);
  assert.match(alerts[0].affectedSummary, /Rahim \(10001\)/);
  assert.match(alerts[0].affectedSummary, /Karim \(10002\)/);
});

test("suppresses repeat alert during cooldown and re-alerts only when cooldown elapsed AND count worsened", async () => {
  const baseTime = new Date("2026-12-10T10:00:00Z");
  const inventory4Offline = [
    { id: 1, onu_id: "EPON0/1:1", pon_port: "EPON0/1", splitter_label: null, status: "offline", customer_name: "A", customer_username: "a" },
    { id: 2, onu_id: "EPON0/1:2", pon_port: "EPON0/1", splitter_label: null, status: "offline", customer_name: "B", customer_username: "b" },
    { id: 3, onu_id: "EPON0/1:3", pon_port: "EPON0/1", splitter_label: null, status: "offline", customer_name: "C", customer_username: "c" },
    { id: 4, onu_id: "EPON0/1:4", pon_port: "EPON0/1", splitter_label: null, status: "los", customer_name: "D", customer_username: "d" }
  ];

  // Case A: 10 minutes later (within 30m cooldown) -> suppressed even though count grew 3 -> 4
  const alertsA = [];
  const mockA = makeMockQuery({
    device: { id: 11, name: "V-SOL-Main", location: "" },
    inventory: inventory4Offline,
    activeEvents: [{ id: 50, scope_type: "pon", scope_key: "EPON0/1", offline_count: 3, total_count: 4, last_alerted_at: baseTime }]
  });
  await evaluateOltOutages(11, {
    query: mockA.query,
    now: new Date(baseTime.getTime() + 10 * 60 * 1000),
    settings: makeSettings(),
    dispatch: async (p) => { alertsA.push(p); return {}; }
  });
  assert.equal(alertsA.length, 0, "Should not spam during cooldown");
  assert.equal(mockA.updated.length, 1);

  // Case B: 35 minutes later (past cooldown), count still 3 (not worsened) -> suppressed
  const alertsB = [];
  const mockB = makeMockQuery({
    device: { id: 11, name: "V-SOL-Main", location: "" },
    inventory: inventory4Offline.slice(0, 3),
    activeEvents: [{ id: 50, scope_type: "pon", scope_key: "EPON0/1", offline_count: 3, total_count: 4, last_alerted_at: baseTime }]
  });
  await evaluateOltOutages(11, {
    query: mockB.query,
    now: new Date(baseTime.getTime() + 35 * 60 * 1000),
    settings: makeSettings(),
    dispatch: async (p) => { alertsB.push(p); return {}; }
  });
  assert.equal(alertsB.length, 0, "Should not re-alert if count did not worsen");

  // Case C: 35 minutes later (past cooldown) AND count worsened 3 -> 4 -> re-alert
  const alertsC = [];
  const mockC = makeMockQuery({
    device: { id: 11, name: "V-SOL-Main", location: "" },
    inventory: inventory4Offline,
    activeEvents: [{ id: 50, scope_type: "pon", scope_key: "EPON0/1", offline_count: 3, total_count: 4, last_alerted_at: baseTime }]
  });
  await evaluateOltOutages(11, {
    query: mockC.query,
    now: new Date(baseTime.getTime() + 35 * 60 * 1000),
    settings: makeSettings(),
    dispatch: async (p) => { alertsC.push(p); return {}; }
  });
  assert.equal(alertsC.length, 1);
  assert.equal(alertsC[0].kind, "worsening");
  assert.equal(alertsC[0].offlineCount, 4);
});

test("detects splitter-scoped outage independently and sends recovery alert when ONUs return online", async () => {
  const inventoryOffline = [
    { id: 1, onu_id: "EPON0/1:1", pon_port: "EPON0/1", splitter_label: "TJ-01 (1:8)", status: "los", customer_name: "U1", customer_username: "u1" },
    { id: 2, onu_id: "EPON0/1:2", pon_port: "EPON0/1", splitter_label: "TJ-01 (1:8)", status: "los", customer_name: "U2", customer_username: "u2" },
    { id: 3, onu_id: "EPON0/1:3", pon_port: "EPON0/1", splitter_label: "TJ-01 (1:8)", status: "offline", customer_name: "U3", customer_username: "u3" },
    { id: 4, onu_id: "EPON0/1:4", pon_port: "EPON0/1", splitter_label: "TJ-02 (1:8)", status: "online", customer_name: "U4", customer_username: "u4" }
  ];
  const mockTrigger = makeMockQuery({
    device: { id: 11, name: "V-SOL-Main", location: "POP-1" },
    inventory: inventoryOffline
  });
  const triggeredAlerts = [];
  const res1 = await evaluateOltOutages(11, {
    query: mockTrigger.query,
    settings: makeSettings(),
    dispatch: async (p) => { triggeredAlerts.push(p); return {}; }
  });
  assert.equal(res1.triggered.length, 2);
  assert.ok(triggeredAlerts.some((a) => a.scopeType === "splitter" && a.scopeKey === "TJ-01 (1:8)"));
  assert.ok(triggeredAlerts.some((a) => a.scopeType === "pon" && a.scopeKey === "EPON0/1"));

  // Now all ONUs recover
  const inventoryOnline = inventoryOffline.map((r) => ({ ...r, status: "online" }));
  const mockRecover = makeMockQuery({
    device: { id: 11, name: "V-SOL-Main", location: "POP-1" },
    inventory: inventoryOnline,
    activeEvents: [
      { id: 101, scope_type: "pon", scope_key: "EPON0/1", offline_count: 3, total_count: 4, last_alerted_at: new Date() },
      { id: 102, scope_type: "splitter", scope_key: "TJ-01 (1:8)", offline_count: 3, total_count: 3, last_alerted_at: new Date() }
    ]
  });
  const recoveryAlerts = [];
  const res2 = await evaluateOltOutages(11, {
    query: mockRecover.query,
    settings: makeSettings(),
    dispatch: async (p) => { recoveryAlerts.push(p); return {}; }
  });
  assert.equal(res2.recovered.length, 2);
  assert.equal(recoveryAlerts.length, 2);
  assert.ok(recoveryAlerts.every((a) => a.kind === "recovery" && a.offlineCount === 0));
});

test("skips evaluation when disabled or when inventory statuses are uninitialized (all unknown)", async () => {
  const disabledRes = await evaluateOltOutages(11, {
    query: async () => ({ rows: [] }),
    settings: makeSettings({ olt_outage_alert_enabled: "false" }),
    dispatch: async () => { throw new Error("Should not dispatch"); }
  });
  assert.equal(disabledRes.evaluated, false);
  assert.equal(disabledRes.skipped, "disabled");

  const { query } = makeMockQuery({
    device: { id: 11, name: "V-SOL-Main", location: "" },
    inventory: [
      { id: 1, onu_id: "EPON0/1:1", pon_port: "EPON0/1", status: "unknown" },
      { id: 2, onu_id: "EPON0/1:2", pon_port: "EPON0/1", status: "unknown" }
    ]
  });
  const unknownRes = await evaluateOltOutages(11, {
    query,
    settings: makeSettings(),
    dispatch: async () => { throw new Error("Should not dispatch"); }
  });
  assert.equal(unknownRes.evaluated, false);
  assert.equal(unknownRes.skipped, "uninitialized_statuses");
});

test("outage inventory join uses real customer ONU columns (no c.olt_device_id)", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "..", "services", "oltOutageService.js"), "utf8");
  assert.doesNotMatch(src, /c\.olt_device_id|c\.onu_id/);
  assert.match(src, /LOWER\(c\.onu_serial\) = LOWER\(i\.onu_serial\)/);
});

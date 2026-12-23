"use strict";
// Customer 360 live OLT telemetry: the GET /customers/:id/telemetry
// handler serves the DB cache (never a live poll unless POST, and a
// failed refresh falls back to the cache), the health bands / freshness
// helpers, and the Live OLT panels in both views. No live DB, no live OLT.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const oltService = require("../services/olt");
const oltController = require("../controllers/oltController");
const { classifyOpticalSignal, rxHealthBand, getTelemetryFreshness } = require("../services/olt/telemetryHealth");
const sharedSignalHealth = require("../public/js/olt-signal-health");
const { getRxPowerStatus } = require("../lib/network/rxPowerStatus");

const root = path.resolve(__dirname, "..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");

function mockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

function req(params = {}, body = {}, query = {}) {
  return { tenantId: 42, auth: {role:"admin"}, params, body, query, headers: {}, ip: "127.0.0.1", session: { adminUser: "tester" } };
}

function installProxyStub(name, fn) {
  const hadOwn = Object.prototype.hasOwnProperty.call(mikrotik, name);
  const original = mikrotik[name];
  mikrotik[name] = fn;
  return () => { if (hadOwn) mikrotik[name] = original; else delete mikrotik[name]; };
}

const DEVICE_ROW = {
  id: 3,
  tenantId: 42, deviceType: "olt",
  name: "VSOL-OLT-1",
  vendor: "vsol",
  model: "V1600D4",
  managementIp: "192.0.2.10",
  managementPort: null,
  managementUsername: null,
  hasManagementPassword: false,
  connectionMode: "direct",
  snmpVersion: "v2c",
  snmpPort: 161,
  snmpCommunityEncrypted: null,
  hasSnmpCommunity: false,
  technology: "epon",
  oidOverrides: {},
  lastTestAt: null,
  lastTestStatus: null,
  lastTestMessage: null
};

function cachedCustomer(overrides = {}) {
  return {
    id: 5,
    username: "cust5",
    onuMac: "AA:BB:CC:DD:EE:01",
    onuSerial: "VSOL0001",
    oltPonPort: "EPON0/1",
    rxPowerDbm: -20.5,
    observedAt: new Date(Date.now() - 5 * 60 * 1000),
    sourceDeviceId: 3,
    ...overrides
  };
}

function inventoryRow(overrides = {}) {
  return {
    id: 201,
    oltDeviceId: 3,
    onuId: "EPON0/1:1",
    ponPort: "EPON0/1",
    onuMac: "AA:BB:CC:DD:EE:01",
    onuSerial: "VSOL0001",
    status: "online",
    rxPowerDbm: -20.5,
    txPowerDbm: 2.1,
    learnedMacs: [],
    observedAt: new Date(Date.now() - 5 * 60 * 1000),
    receivedAt: new Date(Date.now() - 5 * 60 * 1000),
    ...overrides
  };
}

// DB stub for the telemetry handler: customer row, inventory row by ONU
// MAC, device name. Anything else returns no rows.
function installTelemetryDbStub(t, { customer, inventory }) {
  t.mock.method(db, "query", async (sql) => {
    if (sql.includes("FROM customers WHERE (id=$1")) return { rows: [customer] };
    if (sql.includes("FROM olt_onu_inventory WHERE tenant_id=$1 AND olt_device_id=$2")) return { rows: inventory ? [inventory] : [] };
    if (sql.includes("FROM olt_onu_inventory WHERE olt_device_id=$1 AND pon_port=$2")) return { rows: inventory ? [inventory] : [] };
    if (sql.includes("SELECT name FROM network_devices WHERE id=$1")) return { rows: [{ name: "VSOL-OLT-1" }] };
    if (sql.includes("FROM network_devices WHERE id=$1 AND device_type='olt'")) return { rows: [DEVICE_ROW] };
    return { rows: [], rowCount: 1 };
  });
}

test("telemetry returns CACHED values and never calls the adapter when the OLT is unreachable", async (t) => {
  const poll = t.mock.method(oltService, "pollDevice", async () => {
    throw new Error("SNMP unreachable");
  });
  installTelemetryDbStub(t, { customer: cachedCustomer(), inventory: inventoryRow() });

  const res = mockRes();
  await oltController.customerTelemetry(req({ id: "5" }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(poll.mock.calls.length, 0, "cache-only path must never poll the OLT");
  assert.equal(res.payload.ponPort, "EPON0/1");
  assert.equal(res.payload.onuId, "EPON0/1:1");
  assert.equal(res.payload.onuMac, "AA:BB:CC:DD:EE:01");
  assert.equal(res.payload.onuSerial, "VSOL0001");
  assert.equal(res.payload.status, "online");
  assert.equal(res.payload.rxPowerDbm, -20.5);
  assert.equal(res.payload.txPowerDbm, 2.1);
  assert.ok(res.payload.observedAt, "must carry observedAt");
  assert.equal(res.payload.freshness, "live");
  assert.equal(res.payload.health, "good");
  assert.equal(res.payload.deviceId, 3);
  assert.equal(res.payload.deviceName, "VSOL-OLT-1");
});

test("no ONU data -> 200 with null fields, freshness 'awaiting', health 'unknown'", async (t) => {
  const poll = t.mock.method(oltService, "pollDevice", async () => {
    throw new Error("must not be called");
  });
  installTelemetryDbStub(t, {
    customer: cachedCustomer({ onuMac: null, onuSerial: null, oltPonPort: null, rxPowerDbm: null, observedAt: null, sourceDeviceId: null }),
    inventory: null
  });

  const res = mockRes();
  await oltController.customerTelemetry(req({ id: "5" }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(poll.mock.calls.length, 0);
  assert.equal(res.payload.ponPort, null);
  assert.equal(res.payload.onuId, null);
  assert.equal(res.payload.onuMac, null);
  assert.equal(res.payload.onuSerial, null);
  assert.equal(res.payload.status, "unknown");
  assert.equal(res.payload.rxPowerDbm, null);
  assert.equal(res.payload.txPowerDbm, null);
  assert.equal(res.payload.observedAt, null);
  assert.equal(res.payload.freshness, "awaiting");
  assert.equal(res.payload.health, "unknown");
  assert.equal(res.payload.deviceId, null);
  assert.equal(res.payload.deviceName, null);
});

test("telemetry: unknown customer -> 404, missing id -> 400", async (t) => {
  t.mock.method(db, "query", async () => ({ rows: [] }));
  const missing = mockRes();
  await oltController.customerTelemetry(req({ id: "999" }), missing);
  assert.equal(missing.statusCode, 404);
  // An alphanumeric key is a USERNAME, not a bad id: with no matching
  // customer it is 404 (live shafikul404 case), never 400.
  const unknownName = mockRes();
  await oltController.customerTelemetry(req({ id: "abc" }), unknownName);
  assert.equal(unknownName.statusCode, 404);
  const bad = mockRes();
  await oltController.customerTelemetry(req({ id: "" }), bad);
  assert.equal(bad.statusCode, 400);
});

test("health bands: 3-tier RX thresholds, overload guard, and offline/LOS override", () => {
  // Backend telemetryHealth delegates to the exact same shared helper as the browser.
  assert.equal(rxHealthBand, sharedSignalHealth.rxHealthBand);
  assert.equal(classifyOpticalSignal, sharedSignalHealth.classifyOpticalSignal);

  // Overload: > -8.0 dBm
  assert.equal(rxHealthBand(-7.9, "online"), "overload");
  assert.equal(rxHealthBand(-5.0, "online"), "overload");
  assert.equal(classifyOpticalSignal(-7.9, "online").label, "Overload");
  assert.equal(classifyOpticalSignal(-7.9, "online").badgeClass, "text-bg-danger");

  // Good: -23.0 dBm to -8.0 dBm (inclusive)
  assert.equal(rxHealthBand(-8.0, "online"), "good");
  assert.equal(rxHealthBand(-20.0, "online"), "good");
  assert.equal(rxHealthBand(-23.0, "online"), "good");
  assert.equal(classifyOpticalSignal(-19.59, "online").label, "Good");
  assert.equal(classifyOpticalSignal(-19.59, "online").badgeClass, "text-bg-success");

  // Warning: -26.0 dBm to -23.1 dBm
  assert.equal(rxHealthBand(-23.1, "online"), "warning");
  assert.equal(rxHealthBand(-24.5, "online"), "warning");
  assert.equal(rxHealthBand(-26.0, "online"), "warning");
  assert.equal(rxHealthBand("-26", "online"), "warning"); // numeric strings work
  assert.equal(classifyOpticalSignal(-24.5, "online").label, "Warning");
  assert.match(classifyOpticalSignal(-24.5, "online").badgeClass, /text-bg-warning/);

  // Critical / Loss: < -26.0 dBm OR offline / LOS / power_off
  assert.equal(rxHealthBand(-26.1, "online"), "critical");
  assert.equal(rxHealthBand(-28.0, "online"), "critical");
  assert.equal(classifyOpticalSignal(-26.1, "online").label, "Critical / Loss");
  assert.equal(classifyOpticalSignal(-26.1, "online").badgeClass, "text-bg-danger");
  assert.equal(rxHealthBand(-20, "los"), "los"); // LOS beats a good reading
  assert.equal(rxHealthBand(null, "los"), "los");
  assert.equal(rxHealthBand(-20, "LOS"), "los"); // status is case-insensitive
  assert.equal(rxHealthBand(-20, "offline"), "critical"); // offline is Critical / Loss
  assert.equal(classifyOpticalSignal(-20, "offline").label, "Critical / Loss");
  assert.equal(rxHealthBand(null, "power_off"), "critical");

  // Null / unavailable while online -> No OPM data
  assert.equal(rxHealthBand(null, "online"), "unknown");
  assert.equal(rxHealthBand(undefined, "online"), "unknown");
  assert.equal(rxHealthBand("", "online"), "unknown");
  assert.equal(rxHealthBand("not-a-number", "online"), "unknown");
  assert.equal(classifyOpticalSignal(null, "online").label, "No OPM data");
  assert.equal(classifyOpticalSignal(null, "online").badgeClass, "text-bg-secondary");
});

test("freshness: live / stale / awaiting from observedAt + RX", () => {
  const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
  const sixtyMinAgo = new Date(Date.now() - 60 * 60 * 1000);
  assert.equal(getTelemetryFreshness(fiveMinAgo, -20), "live");
  assert.equal(getTelemetryFreshness(fiveMinAgo.toISOString(), -20), "live");
  assert.equal(getTelemetryFreshness(sixtyMinAgo, -20), "stale");
  assert.equal(getTelemetryFreshness(null, -20), "awaiting");
  assert.equal(getTelemetryFreshness(fiveMinAgo, null), "awaiting");
  assert.equal(getTelemetryFreshness(null, null), "awaiting");

  // Underlying classifier: measured within 30 minutes, stale after.
  assert.equal(getRxPowerStatus(fiveMinAgo, -20), "measured");
  assert.equal(getRxPowerStatus(sixtyMinAgo, -20), "stale");
  assert.equal(getRxPowerStatus(null, -20), "awaiting_olt_reading");
  assert.equal(getRxPowerStatus(fiveMinAgo, null), "awaiting_olt_reading");
  assert.equal(getRxPowerStatus(fiveMinAgo, -99), "invalid_reading");
});

test("refresh path falls back to cached values when the poll throws", async (t) => {
  const poll = t.mock.method(oltService, "pollDevice", async () => {
    throw new Error("SNMP unreachable");
  });
  installTelemetryDbStub(t, { customer: cachedCustomer(), inventory: inventoryRow() });

  const res = mockRes();
  await oltController.customerTelemetry({...req({ id: "5" }), method:"POST"}, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(poll.mock.calls.length, 1, "refresh must attempt one bounded poll");
  // Cached values survive the failed refresh.
  assert.equal(res.payload.onuMac, "AA:BB:CC:DD:EE:01");
  assert.equal(res.payload.rxPowerDbm, -20.5);
  assert.equal(res.payload.freshness, "live");
  assert.equal(res.payload.health, "good");
});

test("refresh path serves the fresh reading when the poll succeeds", async (t) => {
  const freshAt = new Date();
  const freshReading = {
    onuId: "EPON0/1:1",
    onuMac: "AA:BB:CC:DD:EE:01",
    onuSerial: "VSOL0001",
    ponPort: "EPON0/1",
    status: "online",
    rxPowerDbm: -19.9,
    txPowerDbm: 2.0,
    learnedMacs: [],
    observedAt: freshAt
  };
  const poll = t.mock.method(oltService, "pollDevice", async () => ({
    supported: true,
    status: "ok",
    readings: [freshReading]
  }));
  const restoreSessions = installProxyStub("getActiveSessionsSafe", async () => ({ sessions: [] }));
  const calls = [];
  let customerReads = 0;
  const staleCustomer = cachedCustomer();
  const freshCustomer = cachedCustomer({ rxPowerDbm: -19.9, observedAt: freshAt });
  t.mock.method(db, "query", async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("FROM customers WHERE (id=$1")) {
      customerReads += 1;
      return { rows: [customerReads === 1 ? staleCustomer : freshCustomer] };
    }
    if (sql.includes("FROM olt_onu_inventory WHERE tenant_id=$1 AND olt_device_id=$2")) {
      return { rows: [inventoryRow({ rxPowerDbm: -19.9, txPowerDbm: 2.0, observedAt: freshAt })] };
    }
    if (sql.includes("SELECT name FROM network_devices WHERE id=$1")) return { rows: [{ name: "VSOL-OLT-1" }] };
    if (sql.includes("FROM network_devices WHERE id=$1 AND device_type='olt'")) return { rows: [{...DEVICE_ROW,tenantId:43}] };
    if (sql.includes("WHERE tenant_id=$1 AND ($2::text IS NULL")) {
      return { rows: [{ id: 5, username: "cust5", fullName: "Customer Five", phone: "01700000005", routerMac: null, onuMac: "AA:BB:CC:DD:EE:01", onuSerial: "VSOL0001", oltPonPort: "EPON0/1" }] };
    }
    return { rows: [], rowCount: 1 };
  });
  try {
    const res = mockRes();
    await oltController.customerTelemetry({...req({ id: "5" }), method:"POST", tenantId:43}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(poll.mock.calls.length, 1);
    assert.equal(customerReads, 2, "handler must re-read the customer after a successful refresh");
    assert.ok(calls.some((c) => c.sql.includes("INSERT INTO olt_onu_inventory")), "fresh readings must be upserted");
    assert.equal(res.payload.rxPowerDbm, -19.9);
    assert.equal(res.payload.txPowerDbm, 2.0);
    assert.equal(res.payload.freshness, "live");
    assert.equal(res.payload.health, "good");
  } finally {
    restoreSessions();
  }
});

test("customer-profile.ejs has the Live OLT panel and fetches the telemetry endpoint", () => {
  const view = read("views/customer-profile.ejs");
  assert.match(view, /Live OLT \/ Optical Telemetry/);
  for (const id of [
    "oltPonPort", "oltOnuId", "oltOnuMac", "oltOnuSerial", "oltOnuStatus",
    "oltRxPower", "oltTxPower", "oltHealthBadge", "oltObservedAt", "oltRefreshBtn"
  ]) {
    assert.match(view, new RegExp('id="' + id + '"'), "Live OLT panel must contain #" + id);
  }
  assert.match(view, /\/api\/olt\/customers\/.*\/telemetry/);
  assert.match(view, /loadOltTelemetry/);
  assert.ok(view.includes("refresh?'/refresh':''") && view.includes("method:refresh?'POST':'GET'"));
  assert.match(view, /\/js\/olt-signal-health\.js/);
  assert.match(view, /id="oltSerialOrHealthLabel"/);
  assert.match(view, /id="oltSignalHealthSlot"/);
  assert.match(view, /OltSignalHealth\.classifyOpticalSignal/);
});

test("admin.ejs 360 modal and OLT Auto-Match table use the shared optical signal helper", () => {
  const view = (read("views/admin.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  for (const id of ["cpOnuIdentityMac", "cpOnuStatus", "cpOnuRxPower", "cpOnuTxPower", "cpOnuHealthBadge"]) {
    assert.match(view, new RegExp('id="' + id + '"'), "360 modal must contain #" + id);
  }
  assert.match(view, /async function loadCustomer360OltTelemetry\(customerId\)/);
  assert.match(view, /\/api\/olt\/customers\/.*\/telemetry/);
  assert.match(view, /loadCustomer360OltTelemetry\(customer\.id\)/);
  assert.match(view, /\/js\/olt-signal-health\.js/);
  assert.match(view, /function oltRxBadgeHtml\(rxPowerDbm,status\)/);
  assert.match(view, /OltSignalHealth\.classifyOpticalSignal/);
});

// Live bug (Dec 9 18:48 Dhaka): GET /api/olt/customers/10003/telemetry
// returns {"success":false,"message":"Customer not found."} even though
// Dulal Uddin exists and his ONU is bound. The handler looks the
// customer up by the INTERNAL numeric id only (WHERE id=$1), but the
// Customer 360 page sends the customer CODE (username "10003") — Dulal's
// internal id is 1. The page's own resolver (resolveCustomer360) accepts
// id OR username; this handler must do the same.
test("telemetry resolves a customer by username/code when it differs from the internal id", async (t) => {
  const dulal = {
    id: 1,
    username: "10003",
    onuMac: "A0:94:6A:0A:5C:8E",
    onuSerial: null,
    oltPonPort: "EPON0/29",
    rxPowerDbm: null,
    observedAt: null,
    sourceDeviceId: 11
  };
  const inventory = inventoryRow({
    id: 301,
    oltDeviceId: 11,
    onuId: "EPON0/29:28",
    ponPort: "EPON0/29",
    onuMac: "A0:94:6A:0A:5C:8E",
    onuSerial: null,
    status: "unknown",
    rxPowerDbm: null,
    txPowerDbm: null
  });
  // Models the real customers table: a row exists with id=1 AND
  // username="10003". The old WHERE id=$1 form matches only id=1; the
  // new id-or-username form matches both.
  t.mock.method(db, "query", async (sql, params = []) => {
    if (sql.includes("FROM customers WHERE")) {
      if (sql.includes("LOWER(username)")) return { rows: (params[1] === '10003' || params[0] === 1) ? [dulal] : [] };
      return { rows: params[0] === 1 ? [dulal] : [] };
    }
    if (sql.includes("FROM olt_onu_inventory WHERE tenant_id=$1 AND olt_device_id=$2")) return { rows: [inventory] };
    if (sql.includes("FROM olt_onu_inventory WHERE olt_device_id=$1 AND pon_port=$2")) return { rows: [inventory] };
    if (sql.includes("SELECT name FROM network_devices WHERE id=$1")) return { rows: [{ name: "V-SOL-V1601E04-DP" }] };
    return { rows: [], rowCount: 1 };
  });

  const byCode = mockRes();
  await oltController.customerTelemetry(req({ id: "10003" }, {}, {by:"username"}), byCode);
  assert.equal(byCode.statusCode, 200);
  assert.equal(byCode.payload.success, true);
  assert.equal(byCode.payload.ponPort, "EPON0/29");
  assert.equal(byCode.payload.onuId, "EPON0/29:28");
  assert.equal(byCode.payload.onuMac, "A0:94:6A:0A:5C:8E");
  assert.equal(byCode.payload.rxPowerDbm, null);
  assert.equal(byCode.payload.deviceId, 11);
  assert.equal(byCode.payload.deviceName, "V-SOL-V1601E04-DP");

  const byId = mockRes();
  await oltController.customerTelemetry(req({ id: "1" }), byId);
  assert.equal(byId.statusCode, 200);
  assert.equal(byId.payload.onuId, "EPON0/29:28");
});

// Live bug (2026-12-09, Customer 360 DevTools): GET
// /api/olt/customers/shafikul404/telemetry returned 400 "Invalid customer
// ID." The parseId guard rejected every alphanumeric username before the
// id-or-username query ever ran, so the query fix from PR #330 was dead
// code for usernames like shafikul404. A username must resolve by username.
test("telemetry resolves an alphanumeric username (live shafikul404 case)", async (t) => {
  const shafikul = {
    id: 42,
    username: "shafikul404",
    onuMac: "A0:94:6A:0A:5C:8F",
    onuSerial: null,
    oltPonPort: "EPON0/29",
    rxPowerDbm: null,
    observedAt: null,
    sourceDeviceId: 11
  };
  const inventory = inventoryRow({
    id: 302,
    oltDeviceId: 11,
    onuId: "EPON0/29:29",
    ponPort: "EPON0/29",
    onuMac: "A0:94:6A:0A:5C:8F",
    onuSerial: null,
    status: "unknown",
    rxPowerDbm: null,
    txPowerDbm: null
  });
  installTelemetryDbStub(t, { customer: shafikul, inventory });
  const res = mockRes();
  await oltController.customerTelemetry(req({ id: "shafikul404" }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.ponPort, "EPON0/29");
  assert.equal(res.payload.onuId, "EPON0/29:29");
  assert.equal(res.payload.onuMac, "A0:94:6A:0A:5C:8F");
  assert.equal(res.payload.deviceId, 11);
  assert.equal(res.payload.deviceName, "VSOL-OLT-1");
});

// Live bug (2026-12-09): the OLT page always showed "Inventory last seen:
// —" even after the successful 18:12 push, because the page reads
// device.lastSeenAt while GET /api/olt/status only returned lastObservedAt.
// The status response must carry lastSeenAt (same value) so the page shows
// the real last-seen time.
test("oltStatus returns lastSeenAt so the OLT page shows the real last-seen time", async (t) => {
  const observedAt = new Date("2026-12-09T18:12:00+06:00");
  // The device row's last_seen_at is maintained by every successful
  // collector push; it is newer than the latest inventory row here, so it
  // is the lastSeenAt the OLT card shows. lastObservedAt stays the
  // inventory-derived value.
  const deviceSeenAt = new Date("2026-12-09T18:15:00+06:00");
  t.mock.method(db, "query", async (sql) => {
    if (sql.includes("FROM network_devices") && sql.includes("device_type='olt'")) {
      return { rows: [{ id: 11, name: "V-SOL-V1601E04-DP", vendor: "V-SOL", model: "V1601E04-DP", managementIp: "172.21.21.2", technology: "epon", lastSeenAt: deviceSeenAt, lastTestStatus: "ok", lastTestAt: deviceSeenAt, lastTestMessage: "Connected via RouterOS collector push" }] };
    }
    if (sql.includes("FROM olt_onu_inventory")) {
      return { rows: [{ oltDeviceId: 11, onuId: "EPON0/29:28", ponPort: "EPON0/29", status: "unknown", observedAt }] };
    }
    return { rows: [] };
  });
  const res = mockRes();
  await oltController.oltStatus(req(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.devices.length, 1);
  assert.equal(res.payload.devices[0].onuTotal, 1);
  assert.equal(res.payload.devices[0].lastObservedAt, observedAt.toISOString());
  assert.equal(res.payload.devices[0].lastSeenAt, deviceSeenAt.toISOString());
  assert.equal(res.payload.devices[0].lastTestStatus, "ok");
  assert.equal(res.payload.devices[0].lastTestMessage, "Connected via RouterOS collector push");
});

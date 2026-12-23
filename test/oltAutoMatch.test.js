"use strict";
// ONU -> customer auto-match: the pure rules in services/olt/autoMatch.js
// plus the controller handlers (GET /:id/auto-match, POST /bind) with a
// mocked DB. No live DB, no live router, no live OLT.

const test = require("node:test");
const assert = require("node:assert/strict");

const { matchOnusToCustomers } = require("../services/olt/autoMatch");
const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const oltController = require("../controllers/oltController");

function mockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

function req(params = {}, body = {}, query = {}) {
  return {
    tenantId: 42,
    params,
    body,
    query,
    headers: {},
    ip: "127.0.0.1",
    session: { adminUser: "tester" }
  };
}

// Stub a proxy-level mikrotik method (own property on the proxy target;
// the get trap returns own properties directly). Same pattern as
// test/customerMacLock.test.js installProxyStub.
function installProxyStub(name, fn) {
  const hadOwn = Object.prototype.hasOwnProperty.call(mikrotik, name);
  const original = mikrotik[name];
  mikrotik[name] = fn;
  return () => { if (hadOwn) mikrotik[name] = original; else delete mikrotik[name]; };
}

const DEVICE_ROW = {
  tenantId: 42,
  id: 3,
  routerId: 1,
  deviceType: "olt",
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

function inventoryRow(overrides = {}) {
  return {
    id: 101,
    oltDeviceId: 3,
    onuId: "EPON0/1:1",
    ponPort: "EPON0/1",
    onuMac: "AA:BB:CC:DD:EE:01",
    onuSerial: "VSOL0001",
    status: "online",
    rxPowerDbm: -20.5,
    txPowerDbm: 1.5,
    learnedMacs: ["AA:BB:CC:DD:EE:11"],
    observedAt: new Date("2026-12-07T04:55:00.000Z"),
    receivedAt: new Date("2026-12-07T04:55:01.000Z"),
    ...overrides
  };
}

test("rule 1: ONU MAC == customers.onu_mac", () => {
  const onu = { onuId: "EPON0/1:1", onuMac: "aa:bb:cc:dd:ee:01", ponPort: "EPON0/1" };
  const customer = { id: 1, username: "u1", onu_mac: "AA:BB:CC:DD:EE:01", router_mac: null };
  const result = matchOnusToCustomers({ onus: [onu], customers: [customer], pppoeSessions: [] });
  assert.equal(result.matched.length, 1);
  assert.equal(result.unmatchedOnus.length, 0);
  assert.equal(result.mismatched.length, 0);
  const entry = result.matched[0];
  assert.equal(entry.customer, customer);
  assert.equal(entry.onu, onu);
  assert.equal(entry.onuMac, "AA:BB:CC:DD:EE:01");
  assert.equal(entry.onuId, "EPON0/1:1");
  assert.equal(entry.ponPort, "EPON0/1");
  assert.deepEqual(entry.evidence, { rule: "onu_mac", onuMac: "AA:BB:CC:DD:EE:01" });
});

test("rule 2a: learned MAC == customers.router_mac", () => {
  const onu = { onuId: "EPON0/1:2", onuMac: "AA:BB:CC:DD:EE:02", learnedMacs: ["aa:bb:cc:dd:ee:12"] };
  const customer = { id: 2, username: "u2", onu_mac: null, router_mac: "AA:BB:CC:DD:EE:12" };
  const result = matchOnusToCustomers({ onus: [onu], customers: [customer], pppoeSessions: [] });
  assert.equal(result.matched.length, 1);
  assert.deepEqual(result.matched[0].evidence, { rule: "learned_mac_router_mac", learnedMac: "AA:BB:CC:DD:EE:12" });
  assert.equal(result.matched[0].routerMac, "AA:BB:CC:DD:EE:12");
});

test("rule 2b: learned MAC == live PPPoE session caller-id for that customer's username", () => {
  const onu = { onuId: "EPON0/1:3", onuMac: "AA:BB:CC:DD:EE:03", learnedMacs: ["AA:BB:CC:DD:EE:13"] };
  const customer = { id: 3, username: "u3", onu_mac: null, router_mac: null };
  const sessions = [{ username: "u3", callerId: "aa:bb:cc:dd:ee:13" }];
  const result = matchOnusToCustomers({ onus: [onu], customers: [customer], pppoeSessions: sessions });
  assert.equal(result.matched.length, 1);
  assert.deepEqual(result.matched[0].evidence, {
    rule: "learned_mac_pppoe_caller_id",
    learnedMac: "AA:BB:CC:DD:EE:13",
    pppoeUsername: "u3"
  });
  assert.equal(result.matched[0].routerMac, "AA:BB:CC:DD:EE:13");
});

test("rule 2 reads learned MACs from the collector shape (raw.clientMacs)", () => {
  const onu = {
    onuId: "EPON0/1:4",
    onuMac: "AA:BB:CC:DD:EE:04",
    raw: { clientMacs: ["AA:BB:CC:DD:EE:14"] }
  };
  const customer = { id: 4, username: "u4", router_mac: "AA:BB:CC:DD:EE:14" };
  const result = matchOnusToCustomers({ onus: [onu], customers: [customer], pppoeSessions: [] });
  assert.equal(result.matched.length, 1);
  assert.equal(result.matched[0].evidence.rule, "learned_mac_router_mac");
});

test("rule 3: pppoe_username == customers.username", () => {
  const onu = { onuId: "EPON0/1:5", onuMac: "AA:BB:CC:DD:EE:05", pppoeUsername: "u5" };
  const customer = { id: 5, username: "U5", onu_mac: null, router_mac: null };
  const result = matchOnusToCustomers({ onus: [onu], customers: [customer], pppoeSessions: [] });
  assert.equal(result.matched.length, 1);
  assert.deepEqual(result.matched[0].evidence, { rule: "pppoe_username", pppoeUsername: "u5" });
});

test("rule 1 wins over rule 3 when both could match different customers", () => {
  const onu = { onuId: "EPON0/1:6", onuMac: "AA:BB:CC:DD:EE:06", pppoeUsername: "other-user" };
  const byMac = { id: 6, username: "by-mac", onu_mac: "AA:BB:CC:DD:EE:06" };
  const byUsername = { id: 7, username: "other-user", onu_mac: null };
  const result = matchOnusToCustomers({ onus: [onu], customers: [byMac, byUsername], pppoeSessions: [] });
  assert.equal(result.matched.length, 1);
  assert.equal(result.matched[0].customer, byMac);
  assert.equal(result.matched[0].evidence.rule, "onu_mac");
});

test("unmatched ONU appears in unmatchedOnus and NOT in matched", () => {
  const onu = { onuId: "EPON0/1:7", onuMac: "AA:BB:CC:DD:EE:07", learnedMacs: ["AA:BB:CC:DD:EE:17"], pppoeUsername: "nobody" };
  const customer = { id: 8, username: "someone-else", onu_mac: "AA:BB:CC:DD:EE:99", router_mac: "AA:BB:CC:DD:EE:98" };
  const result = matchOnusToCustomers({ onus: [onu], customers: [customer], pppoeSessions: [] });
  assert.equal(result.matched.length, 0);
  assert.equal(result.unmatchedOnus.length, 1);
  assert.equal(result.unmatchedOnus[0].onu, onu);
  assert.equal(result.mismatched.length, 0);
});

test("a learned MAC alone (no corroborating customer record) does NOT match", () => {
  const onu = { onuId: "EPON0/1:8", onuMac: "AA:BB:CC:DD:EE:08", learnedMacs: ["AA:BB:CC:DD:EE:18"] };
  const customer = { id: 9, username: "u9", onu_mac: null, router_mac: "AA:BB:CC:DD:EE:19" };
  // No session at all for the learned MAC.
  assert.equal(matchOnusToCustomers({ onus: [onu], customers: [customer], pppoeSessions: [] }).matched.length, 0);
  // A session with that caller-id for a DIFFERENT username still does not match.
  const otherSession = [{ username: "someone-else", callerId: "AA:BB:CC:DD:EE:18" }];
  const result = matchOnusToCustomers({ onus: [onu], customers: [customer], pppoeSessions: otherSession });
  assert.equal(result.matched.length, 0);
  assert.equal(result.unmatchedOnus.length, 1);
});

test("ambiguous ONU MAC (two customers share it) does not match", () => {
  const onu = { onuId: "EPON0/1:9", onuMac: "AA:BB:CC:DD:EE:09" };
  const customers = [
    { id: 10, username: "dup-a", onu_mac: "AA:BB:CC:DD:EE:09" },
    { id: 11, username: "dup-b", onu_mac: "AA:BB:CC:DD:EE:09" }
  ];
  const result = matchOnusToCustomers({ onus: [onu], customers, pppoeSessions: [] });
  assert.equal(result.matched.length, 0);
  assert.equal(result.unmatchedOnus.length, 1);
});

test("mismatched Router MAC: saved router_mac differs from the live caller-id", () => {
  const onu = { onuId: "EPON0/1:10", onuMac: "AA:BB:CC:DD:EE:10", ponPort: "EPON0/1" };
  const customer = { id: 12, username: "u12", onu_mac: "AA:BB:CC:DD:EE:10", router_mac: "AA:BB:CC:DD:EE:44" };
  const sessions = [{ username: "u12", callerId: "AA:BB:CC:DD:EE:55" }];
  const result = matchOnusToCustomers({ onus: [onu], customers: [customer], pppoeSessions: sessions });
  assert.equal(result.matched.length, 1);
  assert.equal(result.matched[0].routerMac, "AA:BB:CC:DD:EE:44"); // saved MAC wins in the matched row
  assert.equal(result.mismatched.length, 1);
  const mismatch = result.mismatched[0];
  assert.equal(mismatch.customer, customer);
  assert.equal(mismatch.onu, onu);
  assert.equal(mismatch.savedRouterMac, "AA:BB:CC:DD:EE:44");
  assert.equal(mismatch.observedRouterMac, "AA:BB:CC:DD:EE:55");
  assert.equal(mismatch.evidence.rule, "saved_router_mac_differs_from_live_caller_id");
});

test("no mismatch when the live caller-id agrees with the saved router MAC", () => {
  const onu = { onuId: "EPON0/1:11", onuMac: "AA:BB:CC:DD:EE:11" };
  const customer = { id: 13, username: "u13", onu_mac: "AA:BB:CC:DD:EE:11", router_mac: "AA:BB:CC:DD:EE:66" };
  const sessions = [{ username: "u13", callerId: "AA:BB:CC:DD:EE:66" }];
  const result = matchOnusToCustomers({ onus: [onu], customers: [customer], pppoeSessions: sessions });
  assert.equal(result.matched.length, 1);
  assert.equal(result.mismatched.length, 0);
});

test("GET /:id/auto-match returns matched/unmatched/mismatched with counts (mocked DB)", async (t) => {
  const inventory = [
    inventoryRow({ id: 101, onuId: "EPON0/1:1", onuMac: "AA:BB:CC:DD:EE:01", learnedMacs: ["AA:BB:CC:DD:EE:11"] }),
    inventoryRow({ id: 102, onuId: "EPON0/1:2", onuMac: "AA:BB:CC:DD:EE:02", onuSerial: "VSOL0002", learnedMacs: ["AA:BB:CC:DD:EE:22"] }),
    inventoryRow({ id: 103, onuId: "EPON0/1:3", onuMac: "AA:BB:CC:DD:EE:03", onuSerial: "VSOL0003", learnedMacs: [], status: "offline" })
  ];
  const customers = [
    { id: 1, username: "cust1", fullName: "Customer One", phone: "01700000001", routerMac: "AA:BB:CC:DD:EE:11", onuMac: null, onuSerial: null, oltPonPort: null },
    { id: 2, username: "cust2", fullName: "Customer Two", phone: "01700000002", routerMac: "AA:BB:CC:DD:EE:99", onuMac: "AA:BB:CC:DD:EE:02", onuSerial: null, oltPonPort: null }
  ];
  const sessions = [{ username: "cust2", callerId: "AA:BB:CC:DD:EE:22" }];
  const restoreSessions = installProxyStub("getActiveSessionsSafe", async () => ({ sessions }));
  const restoreRouter = installProxyStub("getMikroTikService", async () => ({ getActiveSessionsSafe: async () => ({ sessions }) }));

  t.mock.method(db, "query", async (sql) => {
    if (sql.includes("FROM network_devices") && sql.includes("device_type='olt'")) return { rows: [DEVICE_ROW] };
    if (sql.includes("SELECT DISTINCT ON (onu_id)")) return { rows: inventory };
    if (sql.includes("FROM customers")) return { rows: customers };
    return { rows: [] };
  });
  try {
    const res = mockRes();
    await oltController.autoMatch(req({ id: "3" }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.matched.length, 2);
    assert.equal(res.payload.unmatchedOnus.length, 1);
    assert.equal(res.payload.unmatchedOnus[0].onu.onuId, "EPON0/1:3");
    assert.equal(res.payload.mismatched.length, 1);
    assert.deepEqual(res.payload.ambiguous, []);
    assert.deepEqual(res.payload.counts, { matched: 2, unmatched: 1, mismatched: 1, ambiguous: 0 });
    const byOnuMac = new Map(res.payload.matched.map((m) => [m.onuMac, m]));
    assert.equal(byOnuMac.get("AA:BB:CC:DD:EE:01").evidence.rule, "learned_mac_router_mac");
    assert.equal(byOnuMac.get("AA:BB:CC:DD:EE:01").customer.id, 1);
    assert.equal(byOnuMac.get("AA:BB:CC:DD:EE:02").evidence.rule, "onu_mac");
    assert.equal(byOnuMac.get("AA:BB:CC:DD:EE:02").customer.id, 2);
    const mismatch = res.payload.mismatched[0];
    assert.equal(mismatch.savedRouterMac, "AA:BB:CC:DD:EE:99");
    assert.equal(mismatch.observedRouterMac, "AA:BB:CC:DD:EE:22");
    assert.ok(res.payload.checkedAt, "must carry checkedAt");
  } finally {
    restoreRouter();
    restoreSessions();
  }
});

test("GET /:id/auto-match: unknown device -> 404, bad id -> 400", async (t) => {
  t.mock.method(db, "query", async () => ({ rows: [] }));
  const missing = mockRes();
  await oltController.autoMatch(req({ id: "999" }), missing);
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.payload.success, false);
  const bad = mockRes();
  await oltController.autoMatch(req({ id: "abc" }), bad);
  assert.equal(bad.statusCode, 400);
});

test("POST /bind by onuInventoryId writes only ONU identity columns + OLT_ONU_BIND audit row", async (t) => {
  const calls = [];
  const onu = inventoryRow({ id: 42, onuId: "EPON0/1:3", onuMac: "AA:BB:CC:DD:EE:03", onuSerial: "VSOL123", rxPowerDbm: -21.5 });
  t.mock.method(db, "query", async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("FROM olt_onu_inventory WHERE id=$1")) return { rows: [onu] };
    if (sql.includes("FROM customers WHERE")) return { rows: [{ id: 7, username: "cust7" }] };
    return { rows: [], rowCount: 1 };
  });

  const res = mockRes();
  await oltController.bindOnu(req({}, { onuInventoryId: 42, customerId: 7 }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.deepEqual(res.payload.customer, {
    id: 7,
    username: "cust7",
    onuMac: "AA:BB:CC:DD:EE:03",
    onuSerial: "VSOL123",
    oltPonPort: "EPON0/1"
  });

  const update = calls.find((c) => c.sql.includes("UPDATE customers AS c SET"));
  assert.ok(update, "must UPDATE customers");
  assert.match(update.sql, /onu_mac=\$2/);
  assert.match(update.sql, /onu_serial=\$3/);
  assert.match(update.sql, /olt_pon_port=\$4/);
  assert.doesNotMatch(update.sql, /package|profile|router_mac|monthly_bill|password|billing_status/i,
    "bind must not touch package/profile/router/billing fields: " + update.sql);
  assert.deepEqual(update.params.slice(0, 4), [7, "AA:BB:CC:DD:EE:03", "VSOL123", "EPON0/1"]);
  assert.equal(update.params[4], -21.5);

  const audit = calls.find((c) => c.sql.includes("INSERT INTO audit_logs"));
  assert.ok(audit, "must write an audit row");
  assert.equal(audit.params[0], 7);
  assert.equal(audit.params[2], "OLT_ONU_BIND");
  assert.match(audit.params[3], /EPON0\/1:3/);
});

test("POST /bind by onuMac resolves the latest inventory row for that MAC", async (t) => {
  const calls = [];
  const onu = inventoryRow({ id: 43, onuId: "EPON0/1:4", onuMac: "AA:BB:CC:DD:EE:04", onuSerial: "VSOL124", ponPort: "EPON0/1" });
  t.mock.method(db, "query", async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("FROM olt_onu_inventory") && sql.includes("onu_mac=")) return { rows: [onu] };
    if (sql.includes("FROM customers WHERE")) return { rows: [{ id: 8, username: "cust8" }] };
    return { rows: [], rowCount: 1 };
  });

  const res = mockRes();
  await oltController.bindOnu(req({}, { onuMac: "aa-bb-cc-dd-ee-04", customerId: 8 }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.customer.onuMac, "AA:BB:CC:DD:EE:04");
  const lookup = calls.find((c) => c.sql.includes("FROM olt_onu_inventory") && c.sql.includes("onu_mac="));
  assert.deepEqual(lookup.params, [42, "AA:BB:CC:DD:EE:04"]);
});

test("POST /bind validation: missing customerId -> 400, unknown ONU -> 404, unknown customer -> 404", async (t) => {
  t.mock.method(db, "query", async (sql) => {
    if (sql.includes("FROM olt_onu_inventory WHERE id=$1")) return { rows: [] };
    if (sql.includes("FROM customers WHERE")) return { rows: [] };
    return { rows: [], rowCount: 1 };
  });

  const noCustomer = mockRes();
  await oltController.bindOnu(req({}, { onuInventoryId: 42 }), noCustomer);
  assert.equal(noCustomer.statusCode, 400);

  const noOnu = mockRes();
  await oltController.bindOnu(req({}, { onuInventoryId: 42, customerId: 7 }), noOnu);
  assert.equal(noOnu.statusCode, 404);

  const noBody = mockRes();
  await oltController.bindOnu(req({}, { customerId: 7 }), noBody);
  assert.equal(noBody.statusCode, 400);
});

// Live bug (Dec 9 18:17-18:24 Dhaka): the Bind form's "Customer username
// or ID" field rejected the customer code "10003" with "Customer not
// found." — the lookup only matched the INTERNAL numeric id (Dulal's is
// 1). The bind must resolve id OR username, and must UPDATE the resolved
// internal id, not the typed code (otherwise the UPDATE matches no row).
test("POST /bind by customer code resolves the internal id and updates the right row", async (t) => {
  const calls = [];
  const onu = inventoryRow({ id: 44, onuId: "EPON0/29:28", onuMac: "A0:94:6A:0A:5C:8E", onuSerial: null, ponPort: "EPON0/29", rxPowerDbm: null, txPowerDbm: null, status: "unknown" });
  const dulal = { id: 1, username: "10003" };
  t.mock.method(db, "query", async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("FROM olt_onu_inventory WHERE id=$1")) return { rows: [onu] };
    if (sql.includes("FROM customers WHERE")) {
      if (sql.includes("LOWER(username)")) return { rows: (params[1] === 10003 || params[1] === 1) ? [dulal] : [] };
      return { rows: params[1] === 1 ? [dulal] : [] };
    }
    return { rows: [], rowCount: 1 };
  });

  const res = mockRes();
  await oltController.bindOnu(req({}, { onuInventoryId: 44, customerId: 10003 }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.deepEqual(res.payload.customer, {
    id: 1,
    username: "10003",
    onuMac: "A0:94:6A:0A:5C:8E",
    onuSerial: null,
    oltPonPort: "EPON0/29"
  });
  const update = calls.find((c) => c.sql.includes("UPDATE customers AS c SET"));
  assert.ok(update, "must UPDATE customers");
  assert.deepEqual(update.params.slice(0, 2), [1, "A0:94:6A:0A:5C:8E"], "UPDATE must target the resolved internal id, not the typed code");
  const audit = calls.find((c) => c.sql.includes("INSERT INTO audit_logs"));
  assert.ok(audit, "must write an audit row");
  assert.equal(audit.params[0], 1);
});

// Live bug (2026-12-09): the Bind form's "Customer username or ID" field
// rejected an ALPHANUMERIC username with 400 "customerId is required." —
// the parseId guard ran before the id-or-username query, so the PR #330
// query fix was dead code for usernames like shafikul404. The bind must
// resolve an alphanumeric username and UPDATE the resolved internal id.
test("POST /bind by alphanumeric username resolves the internal id and updates the right row", async (t) => {
  const calls = [];
  const onu = inventoryRow({ id: 45, onuId: "EPON0/29:29", onuMac: "A0:94:6A:0A:5C:8F", onuSerial: null, ponPort: "EPON0/29", rxPowerDbm: null, txPowerDbm: null, status: "unknown" });
  const shafikul = { id: 42, username: "shafikul404" };
  t.mock.method(db, "query", async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("FROM olt_onu_inventory WHERE id=$1")) return { rows: [onu] };
    if (sql.includes("FROM customers WHERE")) {
      if (sql.includes("LOWER(username)")) return { rows: (String(params[1] || "").toLowerCase() === "shafikul404" || params[0] === 42) ? [shafikul] : [] };
      return { rows: params[0] === 42 ? [shafikul] : [] };
    }
    return { rows: [], rowCount: 1 };
  });

  const res = mockRes();
  await oltController.bindOnu(req({}, { onuInventoryId: 45, customerId: "shafikul404" }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.deepEqual(res.payload.customer, {
    id: 42,
    username: "shafikul404",
    onuMac: "A0:94:6A:0A:5C:8F",
    onuSerial: null,
    oltPonPort: "EPON0/29"
  });
  const update = calls.find((c) => c.sql.includes("UPDATE customers AS c SET"));
  assert.ok(update, "must UPDATE customers");
  assert.deepEqual(update.params.slice(0, 2), [42, "A0:94:6A:0A:5C:8F"], "UPDATE must target the resolved internal id, not the typed username");
  const audit = calls.find((c) => c.sql.includes("INSERT INTO audit_logs"));
  assert.ok(audit, "must write an audit row");
  assert.equal(audit.params[0], 42);
});

// Audit (2026-12-09): the system was reported to process/match only ONE
// customer (and the wrong one). These tests prove the matcher handles
// MANY customers and MANY ONUs, and never guesses when the evidence is
// shared or conflicting.
test('audit: multiple customers and multiple ONUs all match, none is skipped or mis-linked', () => {
  const customers = [
    { id: 1, username: '10001', onu_mac: 'AA:BB:CC:DD:EE:01', router_mac: null },
    { id: 2, username: '10002', onu_mac: null, router_mac: 'AA:BB:CC:DD:EE:12' },
    { id: 3, username: '10003', onu_mac: null, router_mac: null }
  ];
  const onus = [
    { onuId: 'EPON0/1:1', onuMac: 'aa:bb:cc:dd:ee:01', ponPort: 'EPON0/1' },
    { onuId: 'EPON0/1:2', onuMac: 'aa:bb:cc:dd:ee:02', ponPort: 'EPON0/1', learnedMacs: ['AA:BB:CC:DD:EE:12'] },
    { onuId: 'EPON0/1:3', onuMac: 'aa:bb:cc:dd:ee:03', ponPort: 'EPON0/1', pppoeUsername: '10003' }
  ];
  const result = matchOnusToCustomers({ onus, customers, pppoeSessions: [] });
  assert.equal(result.matched.length, 3);
  assert.equal(result.unmatchedOnus.length, 0);
  assert.equal(result.ambiguous.length, 0);
  const byOnu = new Map(result.matched.map((m) => [m.onuId, m]));
  assert.equal(byOnu.get('EPON0/1:1').customer.id, 1);
  assert.equal(byOnu.get('EPON0/1:1').evidence.rule, 'onu_mac');
  assert.equal(byOnu.get('EPON0/1:2').customer.id, 2);
  assert.equal(byOnu.get('EPON0/1:2').evidence.rule, 'learned_mac_router_mac');
  assert.equal(byOnu.get('EPON0/1:3').customer.id, 3);
  assert.equal(byOnu.get('EPON0/1:3').evidence.rule, 'pppoe_username');
});

test('audit: a PPPoE caller-id shared by two customers matches neither', () => {
  const customers = [
    { id: 11, username: '10011', onu_mac: null, router_mac: null },
    { id: 12, username: '10012', onu_mac: null, router_mac: null }
  ];
  const onus = [
    { onuId: 'EPON0/2:1', onuMac: 'aa:bb:cc:dd:ee:21', ponPort: 'EPON0/2', learnedMacs: ['AA:BB:CC:DD:EE:99'] }
  ];
  const sessions = [
    { username: '10011', callerId: 'AA:BB:CC:DD:EE:99' },
    { username: '10012', callerId: 'AA:BB:CC:DD:EE:99' }
  ];
  const result = matchOnusToCustomers({ onus, customers, pppoeSessions: sessions });
  assert.equal(result.matched.length, 0);
  assert.equal(result.unmatchedOnus.length, 1);
  assert.equal(result.ambiguous.length, 0);
});

test('audit: learned MACs pointing at two different customers are ambiguous, never guessed', () => {
  const customers = [
    { id: 21, username: '10021', onu_mac: null, router_mac: 'AA:BB:CC:DD:EE:31' },
    { id: 22, username: '10022', onu_mac: null, router_mac: 'AA:BB:CC:DD:EE:32' }
  ];
  const onus = [
    { onuId: 'EPON0/2:2', onuMac: 'aa:bb:cc:dd:ee:22', ponPort: 'EPON0/2', learnedMacs: ['AA:BB:CC:DD:EE:31', 'AA:BB:CC:DD:EE:32'] }
  ];
  const result = matchOnusToCustomers({ onus, customers, pppoeSessions: [] });
  assert.equal(result.matched.length, 0);
  assert.equal(result.unmatchedOnus.length, 1);
  assert.equal(result.ambiguous.length, 1);
  assert.equal(result.ambiguous[0].onu.onuId, 'EPON0/2:2');
  assert.deepEqual(result.ambiguous[0].candidates.map((c) => c.id).sort(), [21, 22]);
});

test('POST /unbind clears only the ONU identity columns + OLT_ONU_UNBIND audit row', async (t) => {
  const calls = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes('FROM customers WHERE')) return { rows: [{ id: 1, username: '10003' }] };
    return { rows: [], rowCount: 1 };
  });

  const res = mockRes();
  await oltController.unbindOnu(req({}, { customerId: 10003 }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.deepEqual(res.payload.customer, { id: 1, username: '10003', onuMac: null, oltPonPort: null });

  const update = calls.find((c) => c.sql.includes('UPDATE customers SET'));
  assert.ok(update, 'must UPDATE customers');
  assert.match(update.sql, /onu_mac=NULL/);
  assert.match(update.sql, /olt_pon_port=NULL/);
  assert.doesNotMatch(update.sql, /package|profile|router_mac|monthly_bill|password|billing_status/i,
    'unbind must not touch package/profile/router/billing fields: ' + update.sql);
  assert.deepEqual(update.params, [1]);

  const audit = calls.find((c) => c.sql.includes('INSERT INTO audit_logs'));
  assert.ok(audit, 'must write an audit row');
  assert.equal(audit.params[0], 1);
  assert.equal(audit.params[2], 'OLT_ONU_UNBIND');
});

test('POST /unbind validation: missing customerId -> 400, unknown customer -> 404', async (t) => {
  t.mock.method(db, 'query', async () => ({ rows: [] }));

  const missing = mockRes();
  await oltController.unbindOnu(req({}, {}), missing);
  assert.equal(missing.statusCode, 400);

  const unknown = mockRes();
  await oltController.unbindOnu(req({}, { customerId: 999 }), unknown);
  assert.equal(unknown.statusCode, 404);
});

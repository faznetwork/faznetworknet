"use strict";
// OLT device create: a blank SNMP port must stay null (not default to 161)
// so the VSOL adapter can fall back to the management port — the port the
// admin actually configured to reach a port-forwarded OLT. An explicitly
// set SNMP port is stored as given.
const test = require("node:test");
const assert = require("node:assert/strict");

function mockModule(relativePath, exports) {
  const id = require.resolve(relativePath);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

let lastInsertParams = null;
const mockDb = {
  withTransaction: fn => fn(mockDb),
  query: async (sql, params) => {
    if (/FROM router_devices/i.test(sql)) {
      return { rows: [{ id: 7 }], rowCount: 1 };
    }
    if (/INSERT INTO network_devices/i.test(sql)) {
      lastInsertParams = params;
      return { rows: [{ id: 1, deviceType: "olt", name: "V-SOL OLT" }], rowCount: 1 };
    }
    // Duplicate-name check.
    return { rows: [], rowCount: 0 };
  }
};

mockModule("../db", mockDb);
mockModule("../services/deviceCredentials", { encrypt: (value) => value, decrypt: (value) => value });
mockModule("../services/mikrotikService", {});

const controller = require("../controllers/devicesController");
const create = (...args) => require("../services/tenantContext").runWithTenant(42, () => controller.create(...args));

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

const oltBody = {
  deviceType: "olt",
  name: "V-SOL OLT",
  vendor: "V-SOL",
  technology: "epon",
  routerId: 7,
  managementIp: "103.54.37.182",
  managementPort: 1102,
  connectionMode: "direct",
  snmpVersion: "v2c",
  snmpCommunity: "public"
};

test("create stores null (not 161) when the SNMP port is left blank", async () => {
  const res = response();
  await create({ body: { ...oltBody, snmpPort: "" } }, res);
  assert.equal(res.statusCode, 201, "create must succeed: " + JSON.stringify(res.body));
  assert.ok(Array.isArray(lastInsertParams), "INSERT params must be captured");
  // INSERT param order: $1 deviceType, $2 name, $3 vendor, $4 model, $5 ip,
  // $6 managementPort, $7 managementUsername, $8 password, $9 mac, $10 serial,
  // $11 location, $12 parentDeviceId, $13 notes, $14 connectionMode,
  // $15 snmpVersion, $16 snmpPort, $17 snmpCommunity, $18 technology, $19 oidOverrides.
  assert.equal(lastInsertParams[15], null, "blank SNMP port must stay null so the adapter falls back to the management port");
  assert.equal(lastInsertParams[13], "direct");
  assert.equal(lastInsertParams[14], "v2c");
});

test("create stores an explicitly set SNMP port as given", async () => {
  const res = response();
  await create({ body: { ...oltBody, snmpPort: 1102 } }, res);
  assert.equal(res.statusCode, 201, "create must succeed: " + JSON.stringify(res.body));
  assert.equal(lastInsertParams[15], 1102, "an explicit SNMP port must be stored as given");
});

test("create rejects an out-of-range SNMP port", async () => {
  const res = response();
  await create({ body: { ...oltBody, snmpPort: 70000 } }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /SNMP port must be from 1 to 65535/);
});

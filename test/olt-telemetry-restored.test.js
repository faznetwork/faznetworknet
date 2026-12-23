"use strict";
// OLT telemetry is RESTORED (multi-vendor OLT Management + auto-match +
// Customer 360 live telemetry). This file replaces
// test/legacy-olt-telemetry-removal.test.js, which asserted the retired
// state. The assertions that the /api/olt routes do not exist are gone;
// the assertions below pin the restored state instead.
//
// Kept from the old file: the historical cleanup migration still drops
// olt_telemetry (history, not current state), the Python collector stays
// disabled, and the customer / billing / network-discovery structures
// remain intact.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");
const exists = (relativePath) => fs.existsSync(path.join(root, relativePath));

test("server mounts /api/olt and the router defines every OLT endpoint", () => {
  const server = read("server.js");
  const routes = read("routes/oltRoutes.js");
  const controller = read("controllers/oltController.js");

  assert.match(server, /require\("\.\/routes\/oltRoutes"\)/);
  // PR3 entitlement guard: /api/olt mount requires the tenant's 'olt'
  // feature before the router (auth remains per-route inside it).
  assert.match(server, /app\.use\("\/api\/olt",\s*require\("\.\/services\/tenantEntitlementService"\)\.requireFeature\("olt"\),\s*oltRoutes\)/);

  assert.match(routes, /router\.post\(['"]\/sync-telemetry['"],\s*controller\.syncTelemetry\)/);
  assert.match(routes, /router\.post\(['"]\/:id\/test['"],\s*adminOnly,\s*controller\.testOlt\)/);
  assert.match(routes, /router\.post\(['"]\/:id\/sync['"],\s*adminOnly,\s*controller\.syncOlt\)/);
  assert.match(routes, /router\.get\(['"]\/:id\/auto-match['"],\s*adminOnly,\s*controller\.autoMatch\)/);
  assert.match(routes, /router\.post\(['"]\/bind['"],\s*adminOnly,\s*controller\.bindOnu\)/);
  assert.match(routes, /router\.get\(['"]\/customers\/:id\/telemetry['"],\s*adminOrStaff,\s*controller\.customerTelemetry\)/);
  assert.match(routes, /router\.get\(['"]\/status['"],\s*adminOnly,\s*controller\.oltStatus\)/);
  assert.match(routes, /router\.get\(['"]\/:id\/inventory['"],\s*adminOnly,\s*controller\.oltInventory\)/);

  for (const name of ["syncTelemetry", "testOlt", "syncOlt", "autoMatch", "bindOnu", "customerTelemetry", "oltStatus", "oltInventory"]) {
    assert.match(controller, new RegExp("async function " + name + "\\("), "controller must export " + name);
  }
  assert.match(controller, /module\.exports = \{[\s\S]*syncTelemetry[\s\S]*customerTelemetry[\s\S]*\}/);
});

test("collector ingest endpoint exists and is guarded by OLT_COLLECTOR_TOKEN", () => {
  const controller = read("controllers/oltController.js");
  assert.match(controller, /process\.env\.OLT_COLLECTOR_TOKEN/);
  assert.match(controller, /OLT collector token is not configured/);
  assert.match(controller, /Invalid or missing OLT collector token/);
  assert.match(controller, /INSERT INTO olt_onu_inventory/);
  assert.match(controller, /ON CONFLICT \(olt_device_id, onu_id\)/);
  // The VSOL collector shares the adapter instead of duplicating the parser.
  const collector = read("scripts/olt-collector.js");
  assert.match(collector, /require\(['"]\.\.\/services\/olt\/vsol['"]\)/);
});

test("schema has olt_onu_inventory + network_devices OLT columns and no olt_telemetry table", () => {
  const schema = read("db/schema.sql");

  assert.match(schema, /CREATE TABLE IF NOT EXISTS olt_onu_inventory \(/);
  assert.match(schema, /olt_device_id BIGINT NOT NULL REFERENCES network_devices\(id\) ON DELETE CASCADE/);
  assert.match(schema, /onu_mac MACADDR/);
  assert.match(schema, /status VARCHAR\(20\) NOT NULL DEFAULT 'unknown'\s*CHECK \(status IN \('online', 'offline', 'los', 'power_off', 'unknown'\)\)/);
  assert.match(schema, /learned_macs JSONB NOT NULL DEFAULT '\[\]'::jsonb/);
  assert.match(schema, /UNIQUE \(olt_device_id, onu_id\)/);
  for (const column of [
    "connection_mode", "snmp_version", "snmp_port", "snmp_community_encrypted",
    "technology", "oid_overrides", "last_test_at", "last_test_status", "last_test_message"
  ]) {
    assert.match(schema, new RegExp("ADD COLUMN IF NOT EXISTS " + column + "\\b"), "schema must add network_devices." + column);
  }
  assert.doesNotMatch(schema, /CREATE TABLE IF NOT EXISTS olt_telemetry|ALTER TABLE olt_telemetry/i);
});

test("multi-vendor migration exists and is idempotent", () => {
  const migrationPath = "migrations/20261207_olt_multivendor_automatch.sql";
  assert.ok(exists(migrationPath), migrationPath + " must exist");
  const migration = read(migrationPath);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS olt_onu_inventory/);
  assert.match(migration, /ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS connection_mode/);
  assert.match(migration, /ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS oid_overrides/);
  assert.doesNotMatch(migration, /CREATE TABLE (IF NOT EXISTS )?olt_telemetry/i);
  assert.doesNotMatch(migration, /DROP TABLE olt_telemetry/i);
  // Idempotent: only IF NOT EXISTS forms may create/alter.
  assert.doesNotMatch(migration, /CREATE TABLE olt_onu_inventory \(/);
  assert.doesNotMatch(migration, /ADD COLUMN connection_mode/);
});

test("admin.ejs has the OLT Management form, Test/Sync/Auto-Match UI, NOC widgets, and 360 telemetry", () => {
  const adminView = (read("views/admin.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));

  // OLT Management form: the simple fields only — Name, Vendor, IP,
  // Port, Username, Password, Serial, Location.
  for (const id of ["oltName", "oltVendor", "oltTechnology", "oltModel", "oltManagementIp", "oltSnmpPort", "oltSnmpCommunity", "oltSshPort", "oltManagementUsername", "oltManagementPassword", "oltWebuiUrl", "oltSerialNumber", "oltLocation"]) {
    assert.match(adminView, new RegExp('id="' + id + '"'), "OLT form must contain #" + id);
  }
  assert.match(adminView, /VSOL/);
  assert.match(adminView, /BDCOM/);
  assert.match(adminView, /C-Data/);
  assert.match(adminView, /Huawei/);
  assert.match(adminView, /ZTE/);

  // Per-OLT Test / Sync / Auto-Match buttons and the results wrap.
  assert.match(adminView, /Test OLT Connection/);
  assert.match(adminView, /Sync ONUs/);
  assert.match(adminView, /Auto-Match/);
  assert.match(adminView, /id="oltAutoMatchWrap"/);
  assert.match(adminView, /Auto-Match results/);
  assert.match(adminView, /data-olt-action="test"/);
  assert.match(adminView, /data-olt-action="sync"/);
  assert.match(adminView, /data-olt-action="automatch"/);

  // NOC widgets.
  assert.match(adminView, /async function refreshNocOltStatus/);
  for (const id of ["nocFiberValue", "nocFiberSub", "nocPonSummary", "nocOltStatus", "nocOltName", "nocOltAddress", "nocOnuTotal", "nocPonActive", "nocOltSeen"]) {
    assert.match(adminView, new RegExp('id="' + id + '"'), "NOC must contain #" + id);
  }

  // 360 modal telemetry fields.
  for (const id of ["cpOnuIdentityMac", "cpOnuStatus", "cpOnuRxPower", "cpOnuTxPower", "cpOnuHealthBadge"]) {
    assert.match(adminView, new RegExp('id="' + id + '"'), "360 modal must contain #" + id);
  }
  assert.match(adminView, /loadCustomer360OltTelemetry/);
  assert.match(adminView, /\/api\/olt\/customers\/.*\/telemetry/);
});

test("customer-profile.ejs has the Live OLT panel", () => {
  const view = read("views/customer-profile.ejs");
  assert.match(view, /Live OLT \/ Optical Telemetry/);
  for (const id of [
    "oltPonPort", "oltOnuId", "oltOnuMac", "oltOnuSerial", "oltOnuStatus",
    "oltRxPower", "oltTxPower", "oltHealthBadge", "oltObservedAt", "oltRefreshBtn"
  ]) {
    assert.match(view, new RegExp('id="' + id + '"'), "Live OLT panel must contain #" + id);
  }
  assert.match(view, /\/api\/olt\/customers\/.*\/telemetry/);
});

test("Python collector stays disabled", () => {
  const collector = read("local-olt-collector/collector.py");
  assert.doesNotMatch(collector, /pysnmp|urllib\.request|def collect\(|def push\(|while\s+True|RENDER_INGEST_URL/);
  assert.match(collector, /OLT telemetry collector is disabled/);
});

test("historical cleanup migration still drops olt_telemetry (history, not current state)", () => {
  const migration = read("migrations/20261025_disable_olt_telemetry.sql");

  assert.match(migration, /UPDATE\s+customers\s+SET[\s\S]*onu_rx_power_dbm\s*=\s*NULL/i);
  assert.match(migration, /onu_rx_power_observed_at\s*=\s*NULL/i);
  assert.match(migration, /onu_rx_power_source_device_id\s*=\s*NULL/i);
  assert.match(migration, /DROP TABLE olt_telemetry/i);
  assert.match(migration, /onu_mac\s*=\s*NULL/i);
  assert.match(migration, /olt_pon_port\s*=\s*NULL/i);
  const customerUpdate = migration.match(/UPDATE\s+customers[\s\S]*?;/i)?.[0] || "";
  assert.match(customerUpdate, /onu_mac\s*=\s*NULL/i);
  assert.match(customerUpdate, /olt_pon_port\s*=\s*NULL/i);
  assert.doesNotMatch(customerUpdate, /router_mac|username|password|balance|package|billing|transaction/i);
  assert.doesNotMatch(migration, /DELETE FROM\s+customers/i);
  assert.match(migration, /to_regclass/i);
});

test("customer, billing, and MikroTik network-discovery structures remain intact", () => {
  const schema = read("db/schema.sql");
  const customerController = read("controllers/customerController.js");
  const networkMapController = read("controllers/networkMapController.js");
  const networkMapRoutes = read("routes/networkMapRoutes.js");
  const networkDiscovery = read("jobs/networkDiscovery.js");

  assert.match(schema, /CREATE TABLE IF NOT EXISTS customers/i);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS network_devices/i);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS network_observations/i);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS network_discovery_runs/i);
  assert.match(customerController, /FROM pppoe_live_sessions/i);
  assert.match(customerController, /FROM transactions/i);
  assert.match(customerController, /FROM packages/i);
  assert.match(networkMapController, /FROM network_observations/i);
  assert.match(networkMapController, /pppoe_session/i);
  assert.match(networkMapController, /routerMac/);
  assert.match(networkMapRoutes, /router\.get\("\/customers\/:id", controller\.getCustomerMap\)/);
  assert.match(networkDiscovery, /routeros_api|mikrotik_api/);
  assert.match(networkDiscovery, /routerMac/);
});

test("customer creation and edit preserve SQL parameter slots (ONU fields stay null on create/edit)", () => {
  // Carried over from the retired guard test: customer create/edit still
  // nulls the ONU identity fields (only the OLT bind endpoint writes them).
  const customerController = read("controllers/customerController.js");
  assert.match(customerController, /onuMac:\s*null/);
  assert.match(customerController, /oltPonPort:\s*null/);
  assert.match(customerController, /null, customer\.remarks \|\| null, customer\.expirationDate/);
  assert.match(customerController, /customer\.alternativePhone \|\| null, null, customer\.distributionBox/);
  assert.match(customerController, /areaZone,distributionBox,null,remarks,expirationDate,alternativePhone,null,distributionBox/);
  assert.doesNotMatch(customerController, /c\.phone,c\.onu_mac,c\.router_mac/);
  assert.doesNotMatch(customerController, /onuMac:clean\(customer\.onu_mac/);
  assert.doesNotMatch(customerController, /oltPonPort:clean\(customer\.olt_pon_port/);
  assert.match(customerController, /routerMac=hasOwn\(\"routerMac\"\)\?clean\(body\.routerMac,100\):clean\(row\.router_mac,100\)/);
  assert.match(customerController, /callerId:routerMac\|\|undefined/);
  assert.match(customerController, /FROM transactions/);
  assert.match(customerController, /billing_status/);
});

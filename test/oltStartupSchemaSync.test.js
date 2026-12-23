"use strict";
// Hotfix follow-up to PR #313: after the merge, live Render showed
// `column "protocol" does not exist` on the OLT Management page.
//
// db/schema.sql is applied as ONE all-or-nothing query, so any earlier
// statement in the file that fails against live data rolls the whole
// file back — including the `protocol` ALTER — while the app boots
// anyway. db/init.js therefore runs a startup OLT column sync BEFORE
// the schema query: the same 13 ALTERs as individual statements, so
// each succeeds even if the schema application later fails.
//
// This file proves, with a mocked DB (no live DB, no live OLT):
//   (a) the sync adds exactly the missing OLT columns to an existing
//       network_devices table that lacks `protocol` (and others), the
//       ALTERs it issues match db/schema.sql verbatim, a fresh DB is a
//       clean skip, an already-synced DB is a no-op, and a sync failure
//       never fails the boot;
//   (b) the protocol dimension is gone: there is no Web UI protocol to
//       select anywhere — the facade always polls SNMP, deviceForPoll
//       carries no protocol/connectionMode, and the admin UI has no
//       Protocol select. A stored `protocol` value (e.g. 'web-https'
//       from before the removal) is ignored, never routed on.
//   (c) initializeDatabase() still runs cleanup -> sync -> schema, in
//       that order.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const db = require("../db");
const dbInit = require("../db/init");
const { testDevice } = require("../services/olt");
const { deviceForPoll } = require("../controllers/oltController");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

const OLT_COLUMNS = [
  "tenant_id",
  "pop_id",
  "management_port",
  "management_username",
  "encrypted_management_password",
  "connection_mode",
  "protocol",
  "snmp_version",
  "snmp_port",
  "snmp_community_encrypted",
  "technology",
  "oid_overrides",
  "last_test_at",
  "last_test_status",
  "last_test_message"
];

const CREATE_COLUMNS = [
  "id", "device_type", "name", "vendor", "model", "management_ip",
  "mac_address", "serial_number", "location", "parent_device_id",
  "notes", "last_seen_at", "created_at", "updated_at"
];

// ---------------------------------------------------------------------------
// (a) Startup OLT column sync — fake db.query evaluating the sync SQL
// against an in-memory network_devices column set, exactly as Postgres
// would (to_regclass probe, information_schema probe, IF NOT EXISTS
// ALTERs that add the column).
// ---------------------------------------------------------------------------
function createOltFake({ tableExists = true, columns = [...CREATE_COLUMNS, ...OLT_COLUMNS], failAlter = null } = {}) {
  const state = {
    tableExists,
    columns: new Set(columns),
    calls: [],
    alterSql: []
  };
  const query = async (sql) => {
    const s = String(sql);
    state.calls.push(s);
    if (s.includes("to_regclass('public.network_devices')")) {
      return { rows: [{ network_devices_table: state.tableExists ? "network_devices" : null }] };
    }
    if (s.includes("FROM information_schema.columns")) {
      return { rows: [...state.columns].map((column_name) => ({ column_name })) };
    }
    const match = s.match(/^ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS ([a-z_]+)\b/);
    if (match) {
      state.alterSql.push(s);
      if (failAlter && failAlter === match[1]) throw new Error("simulated ALTER failure for " + match[1]);
      state.columns.add(match[1]);
      return { rows: [], rowCount: 0 };
    }
    throw new Error("Unexpected OLT sync SQL: " + s.slice(0, 120));
  };
  return { state, query };
}

test("(a) startup sync adds exactly the missing OLT columns, including protocol", async () => {
  const oldQuery = db.query;
  // An existing table from before PR #306/#313: CREATE TABLE columns only,
  // plus management_port/management_username (added earlier) — protocol,
  // encrypted_management_password and connection_mode are missing.
  const fake = createOltFake({
    columns: [...CREATE_COLUMNS, "management_port", "management_username"]
  });
  try {
    db.query = fake.query;
    const result = await dbInit.syncOltDeviceColumns();
    assert.equal(result.skipped, false);
    assert.deepEqual(result.added.sort(), [
      "connection_mode", "encrypted_management_password", "last_test_at",
      "last_test_message", "last_test_status", "oid_overrides", "pop_id", "protocol",
      "snmp_community_encrypted", "snmp_port", "snmp_version", "technology", "tenant_id"
    ].sort(), "every missing OLT column is added, no existing column is re-added");
    assert.ok(result.added.includes("protocol"), "protocol is among the added columns");
    assert.equal(fake.state.alterSql.length, 13, "one individual ALTER per missing column, nothing else");
    assert.ok(fake.state.alterSql.every((s) => s.startsWith("ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS ")),
      "each ALTER is its own query, not part of the single schema.sql transaction");
    // Follow-up probe shows the table now has all 13 columns.
    const probe = await db.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'network_devices'"
    );
    const present = probe.rows.map((row) => row.column_name);
    for (const column of OLT_COLUMNS) assert.ok(present.includes(column), "column present after sync: " + column);
  } finally {
    db.query = oldQuery;
  }
});

test("(a) the sync ALTERs match db/schema.sql verbatim", async () => {
  const oldQuery = db.query;
  const fake = createOltFake({ columns: [...CREATE_COLUMNS] });
  try {
    db.query = fake.query;
    await dbInit.syncOltDeviceColumns();
    const normalise = (sql) => String(sql).replace(/\s+/g, " ").trim().replace(/;$/, "");
    const schemaAlters = read("db/schema.sql")
      .match(/ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS [^;]+;/g)
      .map(normalise);
    assert.equal(schemaAlters.length, 15, "schema.sql holds exactly the 15 OLT ALTERs");
    assert.deepEqual(
      fake.state.alterSql.map(normalise).sort(),
      schemaAlters.sort(),
      "the startup sync and schema.sql must agree on every column definition"
    );
  } finally {
    db.query = oldQuery;
  }
});

test("(a) startup sync on a fresh database (no network_devices yet) is a clean skip", async () => {
  const oldQuery = db.query;
  const fake = createOltFake({ tableExists: false, columns: [] });
  try {
    db.query = fake.query;
    const result = await dbInit.syncOltDeviceColumns();
    assert.equal(result.skipped, true);
    assert.deepEqual(result.added, []);
    assert.ok(!fake.state.calls.some((s) => s.startsWith("ALTER TABLE")),
      "no ALTER may run before the CREATE TABLE in schema.sql");
    assert.equal(result.error, null);
  } finally {
    db.query = oldQuery;
  }
});

test("(a) startup sync is a no-op once all OLT columns exist", async () => {
  const oldQuery = db.query;
  const fake = createOltFake();
  try {
    db.query = fake.query;
    const result = await dbInit.syncOltDeviceColumns();
    assert.equal(result.skipped, false);
    assert.deepEqual(result.added, []);
    assert.deepEqual(result.alreadyPresent.sort(), [...OLT_COLUMNS].sort());
    assert.ok(!fake.state.calls.some((s) => s.startsWith("ALTER TABLE")),
      "an already-synced database issues no ALTER at all");
  } finally {
    db.query = oldQuery;
  }
});

test("(a) one failing ALTER does not stop the other columns, and never fails the boot", async () => {
  const oldQuery = db.query;
  const oldTestConnection = db.testConnection;
  const fake = createOltFake({ columns: [...CREATE_COLUMNS], failAlter: "protocol" });
  const calls = [];
  try {
    db.testConnection = async () => true;
    db.query = async (sql) => {
      calls.push(String(sql));
      // Cleanup probe + deletes (no rows), then the sync, then the schema.
      if (String(sql).includes("to_regclass('public.transactions')")) {
        return { rows: [{ transactions_table: "transactions", inbox_table: "mfs_sms_inbox" }] };
      }
      if (String(sql).startsWith("INSERT INTO mfs_sms_inbox") || String(sql).startsWith("DELETE FROM transactions")) {
        return { rows: [], rowCount: 0 };
      }
      if (String(sql).startsWith("ALTER TABLE transactions ADD COLUMN IF NOT EXISTS renewal_key") ||
          /^CREATE UNIQUE INDEX IF NOT EXISTS (idx_direct_renewal_key|idx_pgw_external_trx|idx_transactions_normalized_trx) /.test(sql) ||
          String(sql).includes("idx_network_devices_tenant_router") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS customer_wallet_transactions") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS public.pop_hotspot_bindings") ||
          String(sql).includes("ADD COLUMN IF NOT EXISTS last_seen_at") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS public.brand_assets") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS wallet_topup_requests")) return { rows: [] };
      if (String(sql).includes("CREATE TABLE IF NOT EXISTS transactions")) return { rows: [] };
      return fake.query(sql);
    };
    const result = await dbInit.initializeDatabase();
    assert.equal(result.skipped, false, "the schema application still runs after a sync failure");
    assert.equal(result.connected, true);
    assert.ok(calls.some((s) => s.includes("CREATE TABLE IF NOT EXISTS transactions")),
      "the schema query ran even though one ALTER failed");
    assert.ok(fake.state.columns.has("connection_mode"), "columns after the failed ALTER still got added");
    assert.ok(!fake.state.columns.has("protocol"), "the failed ALTER did not add its column");
  } finally {
    db.query = oldQuery;
    db.testConnection = oldTestConnection;
  }
});

test("(a) a sync probe failure never fails the boot", async () => {
  const oldQuery = db.query;
  const oldTestConnection = db.testConnection;
  const calls = [];
  try {
    db.testConnection = async () => true;
    db.query = async (sql) => {
      calls.push(String(sql));
      if (String(sql).includes("to_regclass('public.transactions')")) {
        return { rows: [{ transactions_table: "transactions", inbox_table: "mfs_sms_inbox" }] };
      }
      if (String(sql).startsWith("INSERT INTO mfs_sms_inbox") || String(sql).startsWith("DELETE FROM transactions")) {
        return { rows: [], rowCount: 0 };
      }
      if (String(sql).includes("to_regclass('public.network_devices')")) {
        throw new Error("connection reset during probe");
      }
      if (String(sql).startsWith("ALTER TABLE transactions ADD COLUMN IF NOT EXISTS renewal_key") ||
          /^CREATE UNIQUE INDEX IF NOT EXISTS (idx_direct_renewal_key|idx_pgw_external_trx|idx_transactions_normalized_trx) /.test(sql) ||
          String(sql).includes("idx_network_devices_tenant_router") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS customer_wallet_transactions") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS public.pop_hotspot_bindings") ||
          String(sql).includes("ADD COLUMN IF NOT EXISTS last_seen_at") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS public.brand_assets") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS wallet_topup_requests")) return { rows: [] };
      if (String(sql).includes("CREATE TABLE IF NOT EXISTS transactions")) return { rows: [] };
      throw new Error("Unexpected SQL: " + String(sql).slice(0, 80));
    };
    const result = await dbInit.initializeDatabase();
    assert.equal(result.skipped, false, "the schema application still runs after a sync probe failure");
    assert.ok(calls.some((s) => s.includes("CREATE TABLE IF NOT EXISTS transactions")));
  } finally {
    db.query = oldQuery;
    db.testConnection = oldTestConnection;
  }
});

// ---------------------------------------------------------------------------
// (c) Ordering: cleanup -> sync -> schema in initializeDatabase().
// ---------------------------------------------------------------------------
test("(c) initializeDatabase runs cleanup, then the OLT column sync, then the schema", async () => {
  const oldQuery = db.query;
  const oldTestConnection = db.testConnection;
  const fake = createOltFake({ columns: [...CREATE_COLUMNS, "management_port", "management_username"] });
  const calls = [];
  try {
    db.testConnection = async () => true;
    db.query = async (sql) => {
      calls.push(String(sql));
      if (String(sql).includes("to_regclass('public.transactions')")) {
        return { rows: [{ transactions_table: "transactions", inbox_table: "mfs_sms_inbox" }] };
      }
      if (String(sql).startsWith("INSERT INTO mfs_sms_inbox") || String(sql).startsWith("DELETE FROM transactions")) {
        return { rows: [], rowCount: 0 };
      }
      if (String(sql).startsWith("ALTER TABLE transactions ADD COLUMN IF NOT EXISTS renewal_key") ||
          /^CREATE UNIQUE INDEX IF NOT EXISTS (idx_direct_renewal_key|idx_pgw_external_trx|idx_transactions_normalized_trx) /.test(sql) ||
          String(sql).includes("idx_network_devices_tenant_router") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS customer_wallet_transactions") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS public.pop_hotspot_bindings") ||
          String(sql).includes("ADD COLUMN IF NOT EXISTS last_seen_at") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS public.brand_assets") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS wallet_topup_requests")) return { rows: [] };
      if (String(sql).includes("CREATE TABLE IF NOT EXISTS transactions")) return { rows: [] };
      return fake.query(sql);
    };
    const result = await dbInit.initializeDatabase();
    assert.equal(result.skipped, false);
    const deleteAt = calls.findIndex((s) => s.startsWith("DELETE FROM transactions"));
    const syncAt = calls.findIndex((s) => s.startsWith("ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS protocol"));
    const schemaAt = calls.findIndex((s) => s.includes("CREATE TABLE IF NOT EXISTS transactions"));
    assert.ok(deleteAt >= 0 && syncAt > deleteAt,
      "the OLT column sync must run after the unmatched-transaction cleanup");
    assert.ok(schemaAt > syncAt,
      "the OLT column sync must run before the schema query, so the columns exist even if the schema rolls back");
  } finally {
    db.query = oldQuery;
    db.testConnection = oldTestConnection;
  }
});

// ---------------------------------------------------------------------------
// (b) The protocol dimension is gone: no Web UI protocol exists anywhere
// — the facade always polls SNMP, deviceForPoll carries no
// protocol/connectionMode, and the admin UI has no Protocol select.
// A stored `protocol` value (e.g. 'web-https' from before the removal)
// is ignored, never routed on.
// ---------------------------------------------------------------------------
test("(b) deviceForPoll carries no protocol or connectionMode — only SNMP fields", () => {
  const baseRow = {
    id: 1, vendor: "V-SOL", technology: "epon",
    managementIp: "127.0.0.1", managementPort: 1101,
    managementUsername: null, snmpPort: null, snmpVersion: "v2c",
    snmpCommunityEncrypted: null, encryptedManagementPassword: null,
    oidOverrides: {}
  };
  const poll = deviceForPoll({ ...baseRow, protocol: "web-https", connectionMode: "via_mikrotik" });
  assert.equal(poll.protocol, undefined, "a stored Web UI protocol must not pass through");
  assert.equal(poll.connectionMode, undefined, "a stored connection mode must not pass through");
  assert.equal(poll.snmp_port, null);
  assert.equal(poll.snmp_version, "v2c");
  assert.equal(poll.management_port, 1101, "the management port is the SNMP fallback port");
});

test("(b) the OLT facade always polls SNMP, whatever the stored protocol says", async () => {
  // Unreachable host on an unused port: the SNMP walk must time out
  // cleanly, the result must carry no protocol dimension, and a stored
  // 'web-https' must be ignored — it can never select a Web UI path.
  for (const protocol of [null, undefined, "web-https", "web-http", "bogus"]) {
    const device = {
      vendor: "VSOL",
      technology: "epon",
      management_ip: "127.0.0.1",
      management_port: 11619,
      protocol
    };
    const result = await testDevice(device, { timeoutMs: 1000 });
    assert.equal(result.protocol, undefined, "no protocol dimension for stored protocol: " + String(protocol));
    assert.equal(result.protocolVerification, undefined);
    assert.equal(result.reachable, false);
    assert.equal(result.supported, true);
  }
});

test("(b) the admin UI has no Protocol select and no connection-mode field", () => {
  const adminEjs = (read("views/admin.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.ok(!adminEjs.includes('id="oltProtocol"'), "the OLT form must have no Protocol select");
  assert.ok(!adminEjs.includes('id="oltConnectionMode"'), "the OLT form must have no connection-mode select");
  assert.ok(!adminEjs.includes("oltProtocolLabel"), "no protocol label helper may remain");
  assert.ok(!adminEjs.includes("updateOltProtocolFields"), "no protocol field updater may remain");
  assert.ok(adminEjs.includes('id="oltName"'), "the simple form keeps the Name field");
  assert.ok(adminEjs.includes('id="oltManagementIp"'), "the simple form keeps the Host / IP field");
  assert.ok(adminEjs.includes('id="oltSnmpPort"'), "the OLT form keeps the SNMP Port field");
  assert.ok(adminEjs.includes('id="oltSshPort"'), "the OLT form keeps the SSH Port field");
});

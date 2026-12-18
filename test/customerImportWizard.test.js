"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const service = require("../services/customerImportService");

const PACKAGES = [{ id: 1, plan_name: "Home 500", profile_name: "home-500", price: 500, duration_months: 1 }];
const POPS = [
  { id: 10, name: "FAZ Main (Direct)" },
  { id: 11, name: "KADER HOTSPOT" }
];

function mockQuery({ existing = [], inserts = [] } = {}) {
  const calls = [];
  const query = async (sql, values) => {
    calls.push({ sql, values });
    if (sql.includes("FROM packages")) return { rows: PACKAGES };
    if (sql.includes("FROM pops")) return { rows: POPS };
    if (sql.includes("FROM customers")) return { rows: existing };
    if (sql.includes("INSERT INTO customers")) {
      inserts.push({ sql, values });
      const perRow = 22;
      const count = values.length / perRow;
      return { rows: Array.from({ length: count }, (_, i) => ({ username: values[i * perRow + 4] })) };
    }
    throw new Error("unexpected query: " + sql);
  };
  return { query, calls };
}

const goodRow = (n) => ({
  fullName: "Customer " + n,
  phone: "017" + String(10000000 + n),
  username: "user" + n,
  password: "secret" + n,
  package: "Home 500"
});

test("dry-run flags in-file and DB duplicates, unknown package/POP, bad dates", async () => {
  const { query } = mockQuery({ existing: [{ username: "taken", phone: "01799999999" }] });
  const result = await service.validateRows([
    goodRow(1),
    { ...goodRow(2), username: "user1" },
    { ...goodRow(3), phone: goodRow(1).phone },
    { ...goodRow(4), username: "taken" },
    { ...goodRow(5), phone: "8801799999999" },
    { ...goodRow(6), package: "Nope" },
    { ...goodRow(7), pop: "Ghost POP" },
    { ...goodRow(8), expirationDate: "31/02/2026" },
    { fullName: "", phone: "123", username: "", password: "", package: "" }
  ], { query, tenantId: 1 });
  assert.equal(result.validCount, 1);
  assert.ok(result.rows[1].errors.includes("duplicate_username_in_file"));
  assert.ok(result.rows[2].errors.includes("duplicate_phone_in_file"));
  assert.ok(result.rows[3].errors.includes("duplicate_username"));
  assert.ok(result.rows[4].errors.includes("duplicate_phone"));
  assert.ok(result.rows[5].errors.includes("package_not_found"));
  assert.ok(result.rows[6].errors.includes("pop_not_found"));
  assert.ok(result.rows[7].errors.includes("expiry_date_invalid"));
  assert.ok(result.rows[8].errors.includes("name_required"));
  assert.ok(result.rows[8].errors.includes("phone_invalid"));
  // Defaults: Direct (pop_id NULL) + expiry = connection + package duration.
  assert.equal(result.rows[0].popId, null);
  assert.ok(result.rows[0].expirationDate > result.rows[0].connectionDate);
});

test("tenant quota caps accepted rows", async () => {
  const { query } = mockQuery();
  const result = await service.validateRows([goodRow(1), goodRow(2), goodRow(3)], {
    query, tenantId: 2,
    quotaChecker: async () => ({ allowed: true, current: 8, limit: 10 })
  });
  assert.equal(result.allowance, 2);
  assert.equal(result.validCount, 2);
  assert.ok(result.rows[2].errors.includes("tenant_quota_exceeded"));
});

test("commit inserts batched, tenant-scoped, unverified", async () => {
  const inserts = [];
  const { query } = mockQuery({ inserts });
  const rows = Array.from({ length: 450 }, (_, i) => goodRow(i + 1));
  const result = await service.commitRows(rows, { query, tenantId: 7 });
  assert.equal(result.inserted, 450);
  assert.equal(inserts.length, 3); // 200 + 200 + 50
  for (const insert of inserts) {
    assert.match(insert.sql, /tenant_id/);
    assert.match(insert.sql, /phone_verified_at,email_verified_at/);
    assert.match(insert.sql, /ON CONFLICT DO NOTHING/);
  }
  // First row values: tenant 7, verified stamps NULL (positions 21,22).
  assert.equal(inserts[0].values[0], 7);
  assert.equal(inserts[0].values[20], null);
  assert.equal(inserts[0].values[21], null);
  assert.equal(result.routerSync, "pending_provisioning");
});

test("template CSV has headers and an example row", () => {
  const csv = service.templateCsv();
  assert.match(csv, /Customer Name/);
  assert.match(csv, /PPPoE Username/);
  assert.equal(csv.trim().split("\r\n").length, 2);
});

test("routes are admin-only and UI has no dead import alert", () => {
  const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "customerRoutes.js"), "utf8");
  assert.match(routes, /\/import\/template',requireAdminOnly/);
  assert.match(routes, /\/import\/dry-run',requireAdminOnly/);
  assert.match(routes, /\/import\/commit',requireAdminOnly/);
  const ui = fs.readFileSync(path.join(__dirname, "..", "public", "js", "admin-app.js"), "utf8");
  assert.doesNotMatch(ui, /Bulk import is not enabled/);
  assert.match(ui, /openCustomerImportWizard/);
  assert.match(ui, /\/api\/customers\/import\/dry-run/);
  assert.match(ui, /\/api\/customers\/import\/commit/);
  assert.match(ui, /parseCustomerImportCsv/);
});

test("import locale keys exist with en/bn parity", () => {
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "public", "locales", "en.json"), "utf8"));
  const bn = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "public", "locales", "bn.json"), "utf8"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  assert.ok(en.customer_import_title && bn.customer_import_title);
});

test("dry-run invalid payload: row errors, zero inserts (no commit)", async () => {
  const inserts = [];
  const { query, calls } = mockQuery({ inserts });
  const result = await service.validateRows([
      { fullName: "", phone: "123", username: "", package: "Nope" },
      { fullName: "Bad Date", phone: "01712345678", username: "baddate", password: "x", package: "Home 500", expiryDate: "99/99/9999" }
    ], { tenantId: 1, query });
  assert.equal(result.validCount, 0);
  assert.equal(result.errorCount, 2);
  assert.equal(inserts.length, 0);
  assert.ok(!calls.some((c) => c.sql.includes("INSERT")));
});

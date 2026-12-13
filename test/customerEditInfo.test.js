"use strict";

// Customer 360 Edit Info regressions:
//  - every modal field (name, phone, address, NID, remote port/protocol)
//    must reach the UPDATE — NID used to be silently dropped;
//  - clearing an optional field must clear it, not fall back to stored;
//  - the panel DB save must happen before MikroTik sync, and a router
//    failure must not roll the save back (old order: up to three 30s
//    router calls before the UPDATE, browser aborted at 8s).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const controller = require("../controllers/customerController");
const db = require("../db");
const mikrotikService = require("../services/mikrotikService");

const PHONE = "01712345678";

function mockRes() {
  return {
    statusCode: 200, payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

function customerRow(overrides = {}) {
  return {
    id: 10009, username: "10009", full_name: "Old Name", phone: PHONE,
    email: "old@example.com", password: "pass1234", profile: "45 Mbps",
    package_name: "45 Mbps", billing_cycle: "monthly", billing_status: "unpaid",
    expiration_date: "2027-01-03", connection_date: "2026-12-03",
    billing_expiry_override: false, billing_duration_days: null, pop_id: 1,
    tenant_id: 1, whatsapp_phone: null, telegram_link: null, facebook_link: null,
    alternative_phone: "01812345678", nid: "OLDNID", installation_address: "Old address",
    area_zone: "Old area", distribution_box: "Box1", fiber_drop_core: "Core1",
    remote_address: null, router_remote_port: null, router_remote_protocol: "http",
    router_brand: null, status: "active", phone_verified_at: null, email_verified_at: null,
    ...overrides
  };
}

function installFakes(row, order) {
  const packageRow = { id: 1, plan_name: "45 Mbps", profile_name: "45 Mbps", pool_name: "100 Mbps", rate_limit: "", price: 500, duration_months: 1 };
  const updates = [];
  async function fakeQuery(sql, params = []) {
    const s = String(sql);
    if (s.startsWith("UPDATE customers SET full_name=$1")) {
      order.push("db-update");
      updates.push({ sql: s, params });
      return { rows: [{ ...row, full_name: params[0], phone: params[1] }] };
    }
    if (s.includes("FROM packages WHERE LOWER(plan_name)")) return { rows: [packageRow] };
    if (s.includes("FROM pops WHERE")) return { rows: [{ id: 1, status: "active" }] };
    if (s.startsWith("SELECT * FROM customers WHERE")) {
      const key = String(params[0] || "");
      return { rows: (String(row.id) === key || row.username.toLowerCase() === key.toLowerCase()) ? [{ ...row }] : [] };
    }
    return { rows: [] };
  }
  const originalQuery = db.query;
  const originalWithTransaction = db.withTransaction;
  db.query = fakeQuery;
  db.withTransaction = async (fn) => fn({ query: fakeQuery });
  return { updates, restore() { db.query = originalQuery; db.withTransaction = originalWithTransaction; } };
}

function stubRouter(order, { fail = false } = {}) {
  const orig = {
    testConnection: mikrotikService.testConnection,
    getPppoeSecret: mikrotikService.getPppoeSecret,
    updateSecret: mikrotikService.updateSecret,
    createSecret: mikrotikService.createSecret,
    kickActiveUser: mikrotikService.kickActiveUser
  };
  mikrotikService.testConnection = async () => { order.push("router"); if (fail) throw new Error("router unreachable"); return true; };
  mikrotikService.getPppoeSecret = async () => ({ username: "10009" });
  mikrotikService.updateSecret = async () => ({});
  mikrotikService.createSecret = async () => ({});
  mikrotikService.kickActiveUser = async () => ({});
  return { restore() { Object.assign(mikrotikService, orig); } };
}

function editBody(overrides = {}) {
  return {
    fullName: "New Name", phone: PHONE, alternativePhone: "01912345678",
    email: "old@example.com", whatsappPhone: "", nid: "NEWNID123",
    areaZone: "New area", connectionDate: "2026-12-03",
    billing_expiry_date: "2027-01-03", billing_cycle: "monthly",
    billing_expiry_override: false, installationAddress: "New address, Dhaka",
    distributionBox: "Box2", fiberDropCore: "Core2", password: "pass1234",
    router_remote_port: "8443", router_remote_protocol: "https", router_brand: "TP-Link",
    ...overrides
  };
}

function req(body, id = "10009") {
  return { body, params: { id }, query: {}, auth: { role: "super_admin" }, tenantScope: { global: true } };
}

test("Edit Info persists name, phone, address, NID and remote port/protocol (numeric code)", async () => {
  const order = [];
  const fakes = installFakes(customerRow(), order);
  const router = stubRouter(order);
  try {
    const res = mockRes();
    await controller.updateCustomer(req(editBody()), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(fakes.updates.length, 1);
    const { sql, params } = fakes.updates[0];
    assert.match(sql, /nid=\$40/);
    assert.match(sql, /router_remote_port=\$41/);
    assert.match(sql, /router_remote_protocol=\$42/);
    assert.equal(params[0], "New Name");
    assert.equal(params[1], PHONE);
    assert.equal(params[7], "New address, Dhaka");
    assert.equal(params[39], "NEWNID123");
    assert.equal(params[40], 8443);
    assert.equal(params[41], "https");
    assert.equal(params[42], "TP-Link");
    // DB first, router second.
    assert.deepEqual(order, ["db-update", "router"]);
  } finally { fakes.restore(); router.restore(); }
});

test("Edit Info save survives a MikroTik failure and reports it transparently", async () => {
  const order = [];
  const fakes = installFakes(customerRow(), order);
  const router = stubRouter(order, { fail: true });
  try {
    const res = mockRes();
    await controller.updateCustomer(req(editBody({ fullName: "Saved Anyway" })), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(fakes.updates.length, 1, "DB update must land even when the router is down");
    assert.equal(fakes.updates[0].params[0], "Saved Anyway");
    assert.match(res.payload.routerSyncWarning || "", /Saved in panel, but MikroTik sync failed/);
    assert.match(res.payload.message, /Saved in panel/);
  } finally { fakes.restore(); router.restore(); }
});

test("clearing optional Edit Info fields clears them instead of restoring stored values", async () => {
  const order = [];
  const fakes = installFakes(customerRow(), order);
  const router = stubRouter(order);
  try {
    const res = mockRes();
    await controller.updateCustomer(req(editBody({
      alternativePhone: "", nid: "", installationAddress: "", areaZone: "",
      distributionBox: "", fiberDropCore: "", router_remote_port: "", router_brand: ""
    })), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    const { params } = fakes.updates[0];
    assert.equal(params[7], "", "address cleared");
    assert.equal(params[8], "", "area cleared");
    assert.equal(params[13], "", "alternative phone cleared");
    assert.equal(params[39], null, "NID cleared");
    assert.equal(params[40], null, "remote port cleared");
    assert.equal(params[42], null, "router brand cleared");
  } finally { fakes.restore(); router.restore(); }
});

test("Edit Info rejects empty name/phone and invalid remote port explicitly", async () => {
  const order = [];
  const fakes = installFakes(customerRow(), order);
  const router = stubRouter(order);
  try {
    for (const [body, pattern] of [
      [editBody({ fullName: "  " }), /Full name is required/],
      [editBody({ phone: "" }), /Phone number is required/],
      [editBody({ phone: "12345" }), /valid Bangladesh mobile/],
      [editBody({ router_remote_port: "70000" }), /between 1 and 65535/],
      [editBody({ router_remote_protocol: "ftp" }), /http or https/]
    ]) {
      const res = mockRes();
      await controller.updateCustomer(req(body), res);
      assert.equal(res.statusCode, 400, JSON.stringify(res.payload));
      assert.match(res.payload.message, pattern);
    }
    assert.equal(fakes.updates.length, 0, "nothing saved on validation failure");
  } finally { fakes.restore(); router.restore(); }
});

test("Edit Info modal carries remote port/protocol and submit uses encoded id + long timeout", () => {
  const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
  assert.match(profile, /name="router_remote_port" id="eRemotePort"/);
  assert.match(profile, /name="router_remote_protocol" id="eRemoteProtocol"/);
  assert.match(profile, /\['eRemotePort',c\.routerRemotePort/);
  assert.match(profile, /\['eRemoteProtocol',c\.routerRemoteProtocol/);
  assert.match(profile, /api\('\/api\/customers\/'\+encodeURIComponent\(id\),\{method:'PUT'/);
  assert.match(profile, /timeout:120000/);
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "public", "locales", "en.json"), "utf8"));
  const bn = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "public", "locales", "bn.json"), "utf8"));
  for (const key of ["router_remote_port", "router_remote_protocol", "router_remote_brand"]) {
    assert.ok(en[key] && bn[key], key + " must exist in en and bn");
  }
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort(), "en/bn parity");
});

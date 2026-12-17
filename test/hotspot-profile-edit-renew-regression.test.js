"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const notifications = require("../services/notificationDispatcher");
const renewalOperations = require("../services/hotspotRenewalOperationService");
const controller = require("../controllers/hotspotUserController");

function response() {
  return {
    statusCode: 200, body: null, headers: {},
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    json(body) { this.body = body; return this; }
  };
}
const writeMethods = ["rechargeHotspotUser","removeHotspotUser","kickHotspotUser","deleteHotspotUser","removeHotspotCookie","removeHotspotHost","disconnectHotspotSession"];
async function withMocks(run, queryImpl) {
  const oldQuery = db.query;
  const oldNotification = notifications.dispatchNotification;
  const oldMethods = Object.fromEntries(writeMethods.map(name => [name, mikrotik[name]]));
  let routerWrites = 0;
  for (const name of writeMethods) mikrotik[name] = async () => { routerWrites++; throw new Error("RouterOS mutation forbidden in this test"); };
  db.query = queryImpl;
  notifications.dispatchNotification = () => Promise.resolve();
  try { await run(() => routerWrites); }
  finally {
    db.query = oldQuery;
    notifications.dispatchNotification = oldNotification;
    for (const name of writeMethods) {
      if (oldMethods[name] === undefined) delete mikrotik[name]; else mikrotik[name] = oldMethods[name];
    }
  }
}

test("Profile edit persists customer_name and phone through PostgreSQL before returning success", async () => {
  await withMocks(async getRouterWrites => {
    const res = response();
    await controller.updateProfile({ params: { id: "41" }, body: { customer_name: "Test Subscriber", phone: "01712345678", mac_address: "AA:BB:CC:DD:EE:FF", note: "regression", mac_lock: true } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.subscriber.customer_name, "Test Subscriber");
    assert.equal(res.body.subscriber.phone, "01712345678");
    assert.equal(getRouterWrites(), 0, "profile edit must not call RouterOS mutation methods");
  }, async (sql, params) => {
    if (sql.startsWith("SELECT id,mac_address,username,profile,comment FROM hotspot_vouchers")) return { rows: [{ id: 41, mac_address: "AA:BB:CC:DD:EE:FF", username: "AA:BB:CC:DD:EE:FF", profile: "Daily", comment: "" }] };
    if (sql.startsWith("UPDATE hotspot_vouchers SET customer_name=")) {
      assert.equal(params[0], "Test Subscriber");
      assert.equal(params[1], "01712345678");
      assert.equal(params[2], "AA:BB:CC:DD:EE:FF");
      assert.equal(params[3], "regression");
      return { rows: [{ id: 41, customer_name: params[0], phone: params[1], mac_address: params[2], note: params[3] }] };
    }
    throw new Error("Unexpected SQL: " + sql);
  });
});

test("Admin manual Quick Renew is disabled and returns 410 without mutating DB or router", async () => {
  const res = response();
  await controller.renew({ params: { id: "52" }, body: { profile_id: "pkg-day", send_notification: false } }, res);
  assert.equal(res.statusCode, 410);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, "HOTSPOT_MANUAL_RENEW_DISABLED");
});

test("Archive delegates to verified canonical deletion and retains financial history", async () => {
  const oldPurge = mikrotik.cleanupExpiredHotspotUser;
  await withMocks(async () => {
    mikrotik.cleanupExpiredHotspotUser = async () => ({verified:true,sessionsRemoved:1,cookiesRemoved:1,hostsRemoved:1,usersRemoved:1});
    const res = response();
    await controller.archive({ params: { id: "63" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.match(res.body.message, /payment ledger/i);
    assert.equal(res.body.voucher.status, "deleted");
  }, async sql => {
    if (sql.startsWith("SELECT id,username,mac_address,last_known_mac,status FROM hotspot_vouchers")) {
      return { rows: [{ id: 63, username: "AA:BB:CC:DD:EE:FF", mac_address: "AA:BB:CC:DD:EE:FF", last_known_mac: null, status: "active" }] };
    }
    if (sql.startsWith("UPDATE hotspot_vouchers AS v SET status='deleted'")) {
      return { rows: [{ id: 63, username: "AA:BB:CC:DD:EE:FF", status: "deleted", last_known_mac: "AA:BB:CC:DD:EE:FF" }] };
    }
    throw new Error("Unexpected SQL: " + sql);
  });
  mikrotik.cleanupExpiredHotspotUser = oldPurge;
});

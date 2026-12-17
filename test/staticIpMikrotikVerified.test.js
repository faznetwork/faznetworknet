"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("1. mikrotikService.setSecretRemoteAddress writes, unsets (RouterOS 7), and verifies by read-back", async () => {
  const mikrotik = require("../services/mikrotikService");
  const svc = new mikrotik.MikroTikService();
  let secretState = { ".id": "*1F", name: "10018", "remote-address": "" };
  const writes = [];

  svc._withConnection = async (_label, fn) => fn({
    async write(cmd, params = []) {
      writes.push({ cmd, params });
      if (cmd === "/ppp/secret/print") return [{ ...secretState }];
      if (cmd === "/ppp/secret/set") {
        const ra = params.find((p) => p.startsWith("=remote-address="));
        if (ra) secretState["remote-address"] = ra.slice("=remote-address=".length);
        return [];
      }
      if (cmd === "/ppp/secret/unset") {
        if (params.includes("=value-name=remote-address")) secretState["remote-address"] = "";
        return [];
      }
      return [];
    }
  });

  // Set static IP + read-back verification
  const setRes = await svc.setSecretRemoteAddress("10018", "10.20.0.245");
  assert.equal(setRes.verified, true);
  assert.equal(setRes.remoteAddress, "10.20.0.245");
  assert.ok(writes.some((w) => w.cmd === "/ppp/secret/set" && w.params.includes("=.id=*1F") && w.params.includes("=remote-address=10.20.0.245")));

  // Clear static IP via RouterOS 7 /ppp/secret/unset + read-back verification
  writes.length = 0;
  const clearRes = await svc.setSecretRemoteAddress("10018", "");
  assert.equal(clearRes.verified, true);
  assert.equal(clearRes.remoteAddress, "");
  assert.ok(writes.some((w) => w.cmd === "/ppp/secret/unset" && w.params.includes("=.id=*1F") && w.params.includes("=value-name=remote-address")));

  // Rejects invalid IPv4 cleanly
  await assert.rejects(() => svc.setSecretRemoteAddress("10018", "999.999.1.1"), /Invalid IPv4/);

  // Fails closed if MikroTik read-back does NOT confirm the written IP
  svc._withConnection = async (_label, fn) => fn({
    async write(cmd) {
      if (cmd === "/ppp/secret/print") return [{ ".id": "*1F", name: "10018", "remote-address": "" }];
      return [];
    }
  });
  await assert.rejects(
    () => svc.setSecretRemoteAddress("10018", "10.20.0.245"),
    /did not confirm remote-address 10\.20\.0\.245/
  );
});

test("2. setStaticIp fails honestly when MikroTik fails (zero DB write), kicks only when IP differs, and skips kick on same live IP", async () => {
  const customerController = require("../controllers/customerController");
  const db = require("../db");
  const mikrotik = require("../services/mikrotikService");
  const tenantContext = require("../services/tenantContext");

  const origQuery = db.query;
  const origGetRuntime = mikrotik.runtimePool.getRuntime;

  const dbWrites = [];
  const routerCalls = [];
  let failMikrotik = false;
  let liveSessionIp = "10.20.0.200";

  db.query = async (sql, params = []) => {
    if (/^\s*UPDATE\b/i.test(sql)) dbWrites.push({ sql, params });
    if (sql.includes("FROM router_devices")) {
      return { rows: [{ id: 1, name: "Core", host: "127.0.0.1", port: 8728, username: "admin", password: "secret", api_type: "native_api", is_active: true, status: "active" }] };
    }
    if (sql.includes("SELECT id,username,router_id,remote_address FROM customers")) {
      return { rows: [{ id: 77, username: "10018", router_id: "1", remote_address: null }] };
    }
    return { rows: [], rowCount: 1 };
  };
  mikrotik.runtimePool.getRuntime = () => ({
    async setSecretRemoteAddress(username, ip) {
      routerCalls.push(["setSecretRemoteAddress", username, ip]);
      if (failMikrotik) throw new Error("RouterOS connection refused");
      return { username, remoteAddress: ip, verified: true };
    },
    async getActiveSessionsSafe() {
      return { sessions: liveSessionIp ? [{ username: "10018", address: liveSessionIp }] : [] };
    },
    async kickActiveUser(username) {
      routerCalls.push(["kickActiveUser", username]);
      return { kicked: true, count: 1 };
    }
  });

  const invoke = async (ip) => {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await tenantContext.runWithTenant({ tenantId: 2, isRoot: false }, () =>
      customerController.setStaticIp({ params: { id: "77" }, tenantId: 2, body: { ip }, session: { adminUser: "admin" } }, res)
    );
    return res;
  };

  try {
    // (a) MikroTik offline/error -> 502, success: false, ZERO DB writes!
    failMikrotik = true;
    const errRes = await invoke("10.20.0.245");
    assert.equal(errRes.statusCode, 502);
    assert.equal(errRes.body.success, false);
    assert.equal(errRes.body.code, "MIKROTIK_STATIC_IP_FAILED");
    assert.match(errRes.body.message, /RouterOS connection refused/);
    assert.equal(dbWrites.length, 0, "DB must NOT be updated when MikroTik fails");

    // (b) Online on DIFFERENT IP (10.20.0.200 -> 10.20.0.245) -> verified write + kick + DB update
    failMikrotik = false;
    routerCalls.length = 0;
    dbWrites.length = 0;
    liveSessionIp = "10.20.0.200";
    const diffRes = await invoke("10.20.0.245");
    assert.equal(diffRes.statusCode, 200);
    assert.equal(diffRes.body.verified, true);
    assert.equal(diffRes.body.reconnected, true);
    assert.deepEqual(routerCalls, [
      ["setSecretRemoteAddress", "10018", "10.20.0.245"],
      ["kickActiveUser", "10018"]
    ]);
    assert.ok(dbWrites.some((w) => w.sql.includes("UPDATE pppoe_users SET remote_address=$1")));
    assert.ok(dbWrites.some((w) => w.sql.includes("UPDATE customers SET remote_address=$1")));

    // (c) Pinning the EXACT SAME live IP (10.20.0.245 == 10.20.0.245) -> verified write, NO disconnect!
    routerCalls.length = 0;
    liveSessionIp = "10.20.0.245";
    const sameRes = await invoke("10.20.0.245");
    assert.equal(sameRes.statusCode, 200);
    assert.equal(sameRes.body.reconnected, false);
    assert.deepEqual(routerCalls, [["setSecretRemoteAddress", "10018", "10.20.0.245"]]);
  } finally {
    db.query = origQuery;
    mikrotik.runtimePool.getRuntime = origGetRuntime;
  }
});

test("3. IP Pool bulk pinAllStatic syncs to MikroTik and reports exact synced/alreadyStatic/failed counts", async () => {
  const customerController = require("../controllers/customerController");
  const db = require("../db");
  const mikrotik = require("../services/mikrotikService");
  const tenantContext = require("../services/tenantContext");

  const origQuery = db.query;
  const origGetRuntime = mikrotik.runtimePool.getRuntime;

  const mtCalls = [];
  const dbWrites = [];
  db.query = async (sql, params = []) => {
    if (/^\s*UPDATE\b/i.test(sql)) dbWrites.push({ sql, params });
    if (sql.includes("FROM router_devices")) {
      return { rows: [{ id: 1, name: "Core", host: "127.0.0.1", port: 8728, username: "admin", password: "secret", api_type: "native_api", is_active: true, status: "active" }] };
    }
    if (sql.includes("FROM ip_pools")) {
      return { rows: [{ id: 9, name: "150 Mbps", ranges: "10.50.0.2-10.50.0.254" }] };
    }
    if (sql.includes("SELECT LOWER(username) AS uname,remote_address FROM pppoe_users")) {
      return { rows: [{ uname: "already1", remote_address: "10.50.0.10" }] };
    }
    return { rows: [], rowCount: 1 };
  };
  mikrotik.runtimePool.getRuntime = () => ({
    async getActiveSessionsSafe() {
      return {
        sessions: [
          { username: "already1", address: "10.50.0.10" },
          { username: "gooduser", address: "10.50.0.11" },
          { username: "baduser", address: "10.50.0.12" },
          { username: "otherpool", address: "10.20.0.50" }
        ]
      };
    },
    async setSecretRemoteAddress(username, ip) {
      mtCalls.push([username, ip]);
      if (username === "baduser") throw new Error('PPPoE user "baduser" was not found on MikroTik.');
      return { username, remoteAddress: ip, verified: true };
    }
  });

  try {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await tenantContext.runWithTenant({ tenantId: 2, isRoot: false }, () =>
      customerController.pinAllStatic({ tenantId: 2, body: { pool_id: 9 } }, res)
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.synced, 1);
    assert.equal(res.body.pinned, 1);
    assert.equal(res.body.alreadyStatic, 1);
    assert.equal(res.body.failed, 1);
    assert.equal(res.body.failures[0].username, "baduser");
    assert.deepEqual(mtCalls, [["gooduser", "10.50.0.11"], ["baduser", "10.50.0.12"]]);
    // Only gooduser gets DB updates; baduser is NEVER falsely persisted!
    assert.ok(dbWrites.some((w) => w.params.includes("gooduser")));
    assert.ok(!dbWrites.some((w) => w.params.includes("baduser")));
  } finally {
    db.query = origQuery;
    mikrotik.runtimePool.getRuntime = origGetRuntime;
  }
});

test("4. maybeAutoAssignStaticIp writes verified remote-address to MikroTik and updates both tables", async () => {
  const customerController = require("../controllers/customerController");
  const db = require("../db");
  const mikrotik = require("../services/mikrotikService");
  const tenantContext = require("../services/tenantContext");

  const origQuery = db.query;
  const origGetRuntime = mikrotik.runtimePool.getRuntime;

  const dbWrites = [];
  const mtCalls = [];
  db.query = async (sql, params = []) => {
    if (/^\s*UPDATE\b/i.test(sql)) dbWrites.push({ sql, params });
    if (sql.includes("FROM router_devices")) {
      return { rows: [{ id: 1, name: "Core", host: "127.0.0.1", port: 8728, username: "admin", password: "secret", api_type: "native_api", is_active: true, status: "active" }] };
    }
    if (sql.includes("FROM packages")) {
      return { rows: [{ pool_name: "150 Mbps", remote_address: "150 Mbps" }] };
    }
    if (sql.includes("FROM ip_pools")) {
      return { rows: [{ id: 9, name: "150 Mbps", ranges: "10.50.0.10-10.50.0.12" }] };
    }
    if (sql.includes("SELECT remote_address FROM pppoe_users")) {
      return { rows: [{ remote_address: "10.50.0.10" }] };
    }
    return { rows: [], rowCount: 1 };
  };
  mikrotik.runtimePool.getRuntime = () => ({
    async setSecretRemoteAddress(username, ip) {
      mtCalls.push([username, ip]);
      return { username, remoteAddress: ip, verified: true };
    }
  });

  try {
    const out = await tenantContext.runWithTenant({ tenantId: 2, isRoot: false }, () =>
      customerController.maybeAutoAssignStaticIp({ tenantId: 2, username: "newcust1", profile: "150M-Profile", packageName: "150 Mbps" })
    );
    assert.equal(out.ip, "10.50.0.11");
    assert.equal(out.mikrotikSynced, true);
    assert.deepEqual(mtCalls, [["newcust1", "10.50.0.11"]]);
    assert.ok(dbWrites.some((w) => w.sql.includes("UPDATE pppoe_users SET remote_address=$1")));
    assert.ok(dbWrites.some((w) => w.sql.includes("UPDATE customers SET remote_address=$1")));
  } finally {
    db.query = origQuery;
    mikrotik.runtimePool.getRuntime = origGetRuntime;
  }

  // IP Pool cards are clean: no external Assign button / toggle; Static IP
  // management lives inside the Edit range modal with one unified toggle.
  const adminApp = read("public/js/admin-app.js");
  assert.ok(!adminApp.includes("ipam-assign-static-btn"), "no external Assign Static IPs button on pool cards");
  assert.ok(!adminApp.includes("ipam-auto-static-toggle"), "no external Auto-assign toggle on pool cards");
  assert.ok(!adminApp.includes("Assign Static IPs"), "Assign Static IPs label removed from cards");
  assert.ok(adminApp.includes("Static IP: ON"), "card shows subtle Static IP: ON pill when enabled");
  assert.ok(adminApp.includes("Static IP Mode (Auto-assign &amp; Sync Pool)"), "Edit range modal has unified Static IP toggle");
  assert.ok(adminApp.includes("ipPoolStaticMode"), "modal toggle id present");
  assert.ok(adminApp.includes("auto_assign_static_ip:document.getElementById('ipPoolStaticMode')"), "modal save sends auto_assign_static_ip");
  assert.ok(adminApp.includes("pool?.auto_assign_static_ip===true"), "modal hydrates toggle from saved pool state");
  assert.ok(!adminApp.includes("setInterval(add,2000)"), "fragile setInterval DOM injector removed");
});

test("5. Edit range save ON assigns+verifies pool static IPs; OFF unsets to Dynamic + clears DB", async () => {
  const Module = require("node:module");
  const customerController = require("../controllers/customerController");
  const db = require("../db");
  const mikrotik = require("../services/mikrotikService");
  const tenantContext = require("../services/tenantContext");
  const origQuery = db.query;
  const origGetRuntime = mikrotik.runtimePool.getRuntime;
  const mtCalls = [];
  const dbWrites = [];
  let prevMode = false;
  db.query = async (sql, params = []) => {
    if (/^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql)) dbWrites.push({ sql, params });
    if (sql.includes("SELECT auto_assign_static_ip FROM ip_pools")) return { rows: [{ auto_assign_static_ip: prevMode }] };
    if (sql.includes("FROM router_devices")) return { rows: [{ id: 1, name: "Core", host: "127.0.0.1", port: 8728, username: "admin", password: "secret", api_type: "native_api", is_active: true, status: "active" }] };
    if (sql.includes("FROM pppoe_live_sessions")) return { rows: [{ username: "custA", address: "10.99.0.10" }, { username: "custB", address: "10.99.0.11" }] };
    if (sql.includes("SELECT LOWER(username) AS uname,remote_address FROM pppoe_users")) return { rows: [] };
    if (sql.includes("SELECT username,remote_address FROM pppoe_users")) return { rows: [{ username: "custA", remote_address: "10.99.0.10" }, { username: "otherPoolCust", remote_address: "10.20.0.50" }] };
    return { rows: [], rowCount: 1 };
  };
  mikrotik.runtimePool.getRuntime = () => ({
    async setSecretRemoteAddress(username, ip) { mtCalls.push([username, ip]); return { username, remoteAddress: ip || "", verified: true }; },
    async getActiveSessionsSafe() { return { sessions: [] }; }
  });
  // Load ipPoolController with mocked router pool API (never touches live pools).
  const resolved = path.resolve(__dirname, "../controllers/ipPoolController.js");
  delete require.cache[resolved];
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === resolved && request === "../services/mikrotikService") {
      return {
        async getIpPools() { return [{ id: "*9", name: "Static Test Pool", ranges: "10.99.0.2-10.99.0.254", nextPool: "none" }]; },
        async updateIpPool(id, data) { return { id, ...data }; },
        async createIpPool(data) { return data; },
        async getRouterIdentity() { return "TestRouter"; }
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  let ipPoolController;
  try { ipPoolController = require(resolved); } finally { Module._load = origLoad; }
  const invoke = async (on) => {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await tenantContext.runWithTenant({ tenantId: 2, isRoot: false }, () =>
      ipPoolController.saveOrUpdateIpPool({ tenantId: 2, body: { originalName: "Static Test Pool", name: "Static Test Pool", ranges: "10.99.0.2-10.99.0.254", localAddress: "10.99.0.1", subnet: "10.99.0.0/24", nextPool: "none", auto_assign_static_ip: on } }, res)
    );
    return res;
  };
  try {
    // ON: assigns live pool customers on MikroTik, DB updated after verify.
    prevMode = false;
    const onRes = await invoke(true);
    assert.equal(onRes.body.success, true);
    assert.equal(onRes.body.auto_assign_static_ip, true);
    assert.equal(onRes.body.staticSync.mode, "on");
    assert.equal(onRes.body.staticSync.assigned, 2);
    assert.equal(onRes.body.staticSync.failed, 0);
    assert.deepEqual(mtCalls, [["custA", "10.99.0.10"], ["custB", "10.99.0.11"]]);
    assert.ok(dbWrites.some((w) => w.sql.includes("auto_assign_static_ip=CASE WHEN") && w.params.includes(true)));
    assert.ok(dbWrites.some((w) => w.sql.includes("UPDATE pppoe_users SET remote_address=$1")));
    // OFF: unsets only in-pool static customers, clears both DB tables.
    mtCalls.length = 0; dbWrites.length = 0; prevMode = true;
    const offRes = await invoke(false);
    assert.equal(offRes.body.success, true);
    assert.equal(offRes.body.auto_assign_static_ip, false);
    assert.equal(offRes.body.staticSync.mode, "off");
    assert.equal(offRes.body.staticSync.cleared, 1);
    assert.equal(offRes.body.staticSync.skipped, 1, "other-pool static customer untouched");
    assert.deepEqual(mtCalls, [["custA", null]]);
    assert.ok(dbWrites.some((w) => w.sql.includes("UPDATE pppoe_users SET remote_address=NULL")));
    assert.ok(dbWrites.some((w) => w.sql.includes("UPDATE customers SET remote_address=NULL")));
    assert.match(offRes.body.message, /cleared to Dynamic & verified 1/);
  } finally {
    db.query = origQuery;
    mikrotik.runtimePool.getRuntime = origGetRuntime;
    delete require.cache[resolved];
  }
});

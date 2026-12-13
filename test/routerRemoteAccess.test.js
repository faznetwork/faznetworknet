"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const svc = require("../services/routerRemoteService");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

test("validators: port, protocol, host, range", () => {
  assert.equal(svc.validateRemotePort(8080), 8080);
  assert.equal(svc.validateRemotePort(""), null);
  assert.throws(() => svc.validateRemotePort(0), /1 and 65535/);
  assert.throws(() => svc.validateRemotePort(65536), /1 and 65535/);
  assert.throws(() => svc.validateRemotePort(80.5), /whole number/);
  assert.equal(svc.validateProtocol("HTTPS"), "https");
  assert.throws(() => svc.validateProtocol("ftp"), /http or https/);
  assert.equal(svc.isValidHost("103.1.2.3"), true);
  assert.equal(svc.isValidHost("vpn.example.net"), true);
  assert.equal(svc.isValidHost("http://vpn.example.net"), false);
  assert.equal(svc.isValidHost("vpn.example.net:8080"), false);
  assert.equal(svc.isValidHost("999.1.1.1"), false);
  assert.deepEqual(svc.parsePortRange("1075-1090"), { start: 1075, end: 1090, text: "1075-1090" });
  assert.equal(svc.parsePortRange(""), null);
  assert.throws(() => svc.parsePortRange("1090-1075"), /low-high/);
  assert.throws(() => svc.parsePortRange("1-65535"), /too large/);
  assert.throws(() => svc.validateRouterPublicSettings({ public_access_host: "103.1.2.3" }), /both/);
  assert.deepEqual(
    svc.validateRouterPublicSettings({ public_access_host: "", temp_forward_port_range: "" }),
    { public_access_host: null, temp_forward_port_range: null });
  assert.equal(svc.clampTtlMinutes(5), 15);
  assert.equal(svc.clampTtlMinutes(90), 30);
  assert.equal(svc.clampTtlMinutes("x"), 30);
  assert.equal(svc.directUrl({ protocol: "http", ip: "10.20.0.5", port: 8080 }), "http://10.20.0.5:8080");
  assert.equal(svc.directUrl({ protocol: "http", ip: "bad", port: 8080 }), null);
  assert.equal(svc.pickFreePort({ start: 1075, end: 1077 }, [1075, 1077]), 1076);
  assert.equal(svc.pickFreePort({ start: 1075, end: 1075 }, [1075]), null);
  assert.equal(svc.isOwnRuleComment("faz-temp-forward:abc", "abc"), true);
  assert.equal(svc.isOwnRuleComment("faz-temp-forward:abc", "xyz"), false);
  assert.equal(svc.isOwnRuleComment("manual rule", null), false);
});

function mockDb(overrides = {}) {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    if (/FROM customers/.test(sql)) {
      return { rows: [overrides.customer || {
        id: 7, username: "cust1", status: "active",
        router_remote_port: 8080, router_remote_protocol: "http", router_brand: "TP-Link"
      }] };
    }
    if (/pppoe_live_sessions/.test(sql)) {
      return { rows: overrides.session === null ? [] : [{ address: "10.20.0.5", received_at: new Date() }] };
    }
    if (/FROM router_devices/.test(sql)) {
      return { rows: [overrides.router || {
        id: 3, router_name: "Main", public_access_host: "103.1.2.3", temp_forward_port_range: "1075-1076"
      }] };
    }
    if (/SELECT id, public_host/.test(sql)) return { rows: overrides.activeForward ? [overrides.activeForward] : [] };
    if (/SELECT public_port/.test(sql)) return { rows: (overrides.usedPorts || []).map((p) => ({ public_port: p })) };
    if (/INSERT INTO router_temp_forwards/.test(sql)) {
      if (overrides.insertFails) throw new Error("insert failed");
      return { rows: [{ id: 42, expires_at: params[11], created_at: new Date().toISOString() }] };
    }
    if (/mikrotik_rule_id, f\.comment_token|SELECT id, mikrotik_rule_id/.test(sql)) {
      return { rows: overrides.closeRow ? [overrides.closeRow] : [] };
    }
    if (/status='active' AND expires_at <=/.test(sql)) return { rows: overrides.expired || [] };
    return { rows: [] };
  };
  return { query, calls };
}

test("state: direct URL, configured router, tenant-scoped queries", async () => {
  const { query, calls } = mockDb();
  const state = await svc.getCustomerRemoteState(query, 2, 7);
  assert.equal(state.directUrl, "http://10.20.0.5:8080");
  assert.equal(state.online, true);
  assert.equal(state.router.tempLinkConfigured, true);
  assert.ok(calls.every((c) => !/tenant_id/.test(c.sql) || c.params.includes(2)));
});

test("create temp forward: free port, tagged rule, record, expiry", async () => {
  const { query, calls } = mockDb({ usedPorts: [1075] });
  const created = [];
  const mikrotik = {
    createTempDstNat: async (args) => { created.push(args); return { id: "*1" }; },
    removeTempDstNat: async () => ({ removed: 1 })
  };
  const now = new Date("2026-12-13T12:00:00Z");
  const forward = await svc.createTempForward({
    query, tenantId: 2, customerId: 7, ttlMinutes: 20, createdBy: "admin", mikrotik, now
  });
  assert.equal(forward.publicPort, 1076);
  assert.equal(forward.url, "http://103.1.2.3:1076");
  assert.equal(created[0].targetIp, "10.20.0.5");
  assert.equal(created[0].targetPort, 8080);
  assert.match(created[0].comment, /^faz-temp-forward:[0-9a-f]{24}$/);
  const insert = calls.find((c) => /INSERT INTO router_temp_forwards/.test(c.sql));
  assert.equal(insert.params[0], 2);
  assert.equal(new Date(insert.params[11]).getTime() - now.getTime(), 20 * 60 * 1000);
});

test("create guards: offline, not configured, already active, range exhausted", async () => {
  const mikrotik = { createTempDstNat: async () => ({ id: "*1" }), removeTempDstNat: async () => ({}) };
  await assert.rejects(
    svc.createTempForward({ query: mockDb({ session: null }).query, tenantId: 1, customerId: 7, mikrotik }),
    /offline/);
  await assert.rejects(
    svc.createTempForward({
      query: mockDb({ router: { id: 3, router_name: "Main", public_access_host: null, temp_forward_port_range: null } }).query,
      tenantId: 1, customerId: 7, mikrotik }),
    /not configured/);
  await assert.rejects(
    svc.createTempForward({
      query: mockDb({ activeForward: { id: 9, public_host: "103.1.2.3", public_port: 1075, target_ip: "10.20.0.5", target_port: 8080, protocol: "http", expires_at: new Date(Date.now() + 60000), created_at: new Date() } }).query,
      tenantId: 1, customerId: 7, mikrotik }),
    /already active/);
  await assert.rejects(
    svc.createTempForward({ query: mockDb({ usedPorts: [1075, 1076] }).query, tenantId: 1, customerId: 7, mikrotik }),
    /No free port/);
});

test("create rolls back router rule when DB insert fails", async () => {
  const removed = [];
  const mikrotik = {
    createTempDstNat: async () => ({ id: "*9" }),
    removeTempDstNat: async (args) => { removed.push(args); return { removed: 1 }; }
  };
  await assert.rejects(
    svc.createTempForward({ query: mockDb({ insertFails: true }).query, tenantId: 1, customerId: 7, mikrotik }),
    /insert failed/);
  assert.equal(removed.length, 1);
  assert.equal(removed[0].ruleId, "*9");
  assert.match(removed[0].comment, /^faz-temp-forward:/);
});

test("close + cleanup only remove own tagged rules, failures retry", async () => {
  const removed = [];
  const mikrotik = {
    removeTempDstNat: async (args) => {
      removed.push(args);
      if (args.comment.endsWith("bad")) throw new Error("router down");
      return { removed: 1 };
    }
  };
  const closeDb = mockDb({ closeRow: { id: 42, mikrotik_rule_id: "*1", comment_token: "tok1" } });
  const closed = await svc.closeTempForward({
    query: closeDb.query, tenantId: 1, customerId: 7, forwardId: 42, mikrotik });
  assert.equal(closed.status, "closed");
  assert.equal(removed[0].comment, "faz-temp-forward:tok1");

  const expiredDb = mockDb({ expired: [
    { id: 1, customer_id: 7, mikrotik_rule_id: "*1", comment_token: "good" },
    { id: 2, customer_id: 8, mikrotik_rule_id: "*2", comment_token: "bad" }
  ] });
  const result = await svc.cleanupExpiredForTenant({ query: expiredDb.query, tenantId: 1, mikrotik });
  assert.deepEqual(result, { checked: 2, removed: 1, failed: 1 });
  const updates = expiredDb.calls.filter((c) => /status='expired'/.test(c.sql));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].params[0], 1);
});

test("wiring: schema, init, scope, routes, job, UI, i18n parity", () => {
  const schema = read("db/schema.sql");
  assert.match(schema, /router_remote_port INTEGER/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS router_temp_forwards/);
  assert.match(schema, /public_access_host VARCHAR\(253\)/);
  const init = read("db/init.js");
  assert.match(init, /syncRouterRemoteAccess/);
  assert.match(read("services/tenantSqlScope.js"), /"router_temp_forwards"/);
  const customerRoutes = read("routes/customerRoutes.js");
  assert.match(customerRoutes, /\/:id\/router-remote',requireCustomerOwnership,requireAdminOnly/);
  assert.match(customerRoutes, /temp-link\/:forwardId',requireCustomerOwnership,requireAdminOnly/);
  assert.match(read("routes/routerDeviceRoutes.js"), /remote-access-settings/);
  assert.match(read("server.js"), /startRouterTempForwardCleanup/);
  assert.match(read("jobs/routerTempForwardCleanup.js"), /20261220/);
  const mt = read("services/mikrotikService.js");
  assert.match(mt, /createTempDstNat/);
  assert.match(mt, /faz-temp-forward:/);
  const profile = read("views/customer-profile.ejs");
  assert.match(profile, /router-remote\.js\?v=fix-c360-router-remote-20261214/);
  const admin = read("views/admin.ejs");
  assert.match(admin, /routerPublicAccessHost/);
  assert.match(admin, /admin-app\.js\?v=pr1-router-remote-20261213/);
  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  assert.equal(Object.keys(en).length, Object.keys(bn).length);
  for (const key of ["router_remote_access", "router_remote_direct_open", "router_remote_close_now",
    "router_remote_not_configured", "router_public_access_host"]) {
    assert.ok(en[key] && bn[key], key);
  }
});

test("regression: Customer 360 username key resolves (not numeric id only)", async () => {
  // Live bug: /admin/customers/:username -> data-id=username; FUP
  // usage-records resolves id-or-username, router-remote used id=$1
  // and failed with Customer not found / request failed.
  const { query, calls } = mockDb();
  const state = await svc.getCustomerRemoteState(query, 2, "cust1");
  assert.equal(state.customer.id, 7);
  assert.equal(state.directUrl, "http://10.20.0.5:8080");
  const custCall = calls.find((c) => /FROM customers/.test(c.sql));
  assert.match(custCall.sql, /id::text=\$1 OR LOWER\(username\)=LOWER\(\$1\)/);
  assert.equal(custCall.params[0], "cust1");
  const fwdCall = calls.find((c) => /FROM router_temp_forwards/.test(c.sql) && /customer_id/.test(c.sql));
  assert.equal(fwdCall.params[1], 7);
  const ctrl = read("controllers/routerRemoteController.js");
  assert.match(ctrl, /req\.tenantCustomer\?\.id \?\? req\.params\.id/);
});

test("state: live IP first, saved remote_address fallback, default port 8080", async () => {
  const live = await svc.getCustomerRemoteState(mockDb({
    customer: { id: 7, username: "cust1", status: "active", router_remote_port: null,
      router_remote_protocol: "https", router_brand: null, remote_address: "10.99.0.9" }
  }).query, 1, 7);
  assert.equal(live.directIp, "10.20.0.5");
  assert.equal(live.directUrl, "https://10.20.0.5:8080");
  assert.equal(live.customer.effectiveRemotePort, 8080);

  const offline = await svc.getCustomerRemoteState(mockDb({
    session: null,
    customer: { id: 7, username: "cust1", status: "active", router_remote_port: 8888,
      router_remote_protocol: "http", router_brand: null, remote_address: "10.99.0.9" }
  }).query, 1, 7);
  assert.equal(offline.online, false);
  assert.equal(offline.liveIp, null);
  assert.equal(offline.directIp, "10.99.0.9");
  assert.equal(offline.directUrl, "http://10.99.0.9:8888");

  const noIp = await svc.getCustomerRemoteState(mockDb({
    session: null,
    customer: { id: 7, username: "cust1", status: "active", router_remote_port: null,
      router_remote_protocol: "http", router_brand: null, remote_address: "bad" }
  }).query, 1, 7);
  assert.equal(noIp.directUrl, null);
});

test("UI: top action buttons + temp modal, no bottom card section", () => {
  const js = read("public/js/router-remote.js");
  assert.match(js, /customer360-action-dock/);
  assert.match(js, /accessRouterBtn/);
  assert.match(js, /tempLinkBtn/);
  assert.match(js, /router_remote_access_router/);
  assert.match(js, /tempLinkModal/);
  assert.match(js, /router_remote_close_now/);
  assert.match(js, /router_remote_not_configured/);
  assert.doesNotMatch(js, /routerRemoteCard/);
  assert.doesNotMatch(js, /Save remote settings|router_remote_save"/);
  const profile = read("views/customer-profile.ejs");
  assert.doesNotMatch(profile, /routerRemoteCard|Router Remote Access/);
  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  for (const key of ["router_remote_access_router", "router_remote_temp_link_short", "router_remote_saved_ip"]) {
    assert.ok(en[key] && bn[key], key);
  }
});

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
      if (overrides.session === null) return { rows: [] };
      return { rows: [overrides.session || { address: "10.20.0.5", received_at: new Date() }] };
    }
    if (/UPDATE customers/.test(sql)) return { rows: [{ id: 7 }] };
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
  const { query, calls } = mockDb({ usedPorts: [1075], session: { address: "10.20.0.5", received_at: new Date("2026-12-13T11:59:00Z") } });
  const created = [];
  const mikrotik = {
    createTempDstNat: async (args) => { created.push(args); return { id: "*1" }; },
    removeTempDstNat: async () => ({ removed: 1 })
  };
  const now = new Date("2026-12-13T12:00:00Z");
  const forward = await svc.createTempForward({
    query, tenantId: 2, customerId: 7, ttlMinutes: 20, createdBy: "admin", mikrotik, now, probeFn: async () => true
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
    svc.createTempForward({ query: mockDb({ usedPorts: [1075, 1076] }).query, tenantId: 1, customerId: 7, mikrotik, probeFn: async () => true }),
    /No free port/);
});

test("create rolls back router rule when DB insert fails", async () => {
  const removed = [];
  const mikrotik = {
    createTempDstNat: async () => ({ id: "*9" }),
    removeTempDstNat: async (args) => { removed.push(args); return { removed: 1 }; }
  };
  await assert.rejects(
    svc.createTempForward({ query: mockDb({ insertFails: true }).query, tenantId: 1, customerId: 7, mikrotik, probeFn: async () => true, proberSnapshot: null }),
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
  assert.match(schema, /router_remote_detected_port INTEGER/);
  assert.match(schema, /router_remote_detected_at TIMESTAMPTZ/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS router_temp_forwards/);
  assert.match(schema, /public_access_host VARCHAR\(253\)/);
  const init = read("db/init.js");
  assert.match(init, /syncRouterRemoteAccess/);
  assert.match(read("services/tenantSqlScope.js"), /"router_temp_forwards"/);
  const customerRoutes = read("routes/customerRoutes.js");
  assert.match(customerRoutes, /\/:id\/router-remote',requireCustomerOwnership,requireAdminOnly/);
  assert.match(customerRoutes, /temp-link\/:forwardId',requireCustomerOwnership,requireAdminOnly/);
  assert.match(customerRoutes, /router-remote\/access',requireCustomerOwnership,requireAdminOnly/);
  assert.match(init, /router_remote_detected_port/);
  assert.match(read("routes/routerDeviceRoutes.js"), /remote-access-settings/);
  assert.match(read("server.js"), /startRouterTempForwardCleanup/);
  assert.match(read("jobs/routerTempForwardCleanup.js"), /20261220/);
  const mt = read("services/mikrotikService.js");
  assert.match(mt, /createTempDstNat/);
  assert.match(mt, /faz-temp-forward:/);
  const profile = read("views/customer-profile.ejs");
  assert.match(profile, /router-remote\.js\?v=remote-code-username-20261215/);
  const admin = read("views/admin.ejs");
  assert.match(admin, /routerPublicAccessHost/);
  assert.match(admin, /admin-app\.js\?v=remote-code-username-20261215/);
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

test("state: live IP only, no saved-IP fallback, no assumed 8080", async () => {
  const live = await svc.getCustomerRemoteState(mockDb({
    customer: { id: 7, username: "cust1", status: "active", router_remote_port: null,
      router_remote_protocol: "https", router_brand: null, remote_address: "10.99.0.9" }
  }).query, 1, 7, { proberSnapshot: null });
  assert.equal(live.directIp, "10.20.0.5");
  assert.equal(live.online, true);
  assert.equal(live.customer.effectiveRemotePort, null);
  assert.equal(live.directUrl, null); // port auto-detected on click, never assumed

  const offline = await svc.getCustomerRemoteState(mockDb({
    session: null,
    customer: { id: 7, username: "cust1", status: "active", router_remote_port: 8888,
      router_remote_protocol: "http", router_brand: null, remote_address: "10.99.0.9" }
  }).query, 1, 7, { proberSnapshot: null });
  assert.equal(offline.online, false);
  assert.equal(offline.liveIp, null);
  assert.equal(offline.directIp, null);
  assert.equal(offline.directUrl, null);
});

test("live IP: prober wins over stale DB row; DB fallback needs <=3 min", async () => {
  const staleRow = { address: "10.20.0.252", received_at: new Date(Date.now() - 60 * 60 * 1000) };
  const prober = { state: "online", data: { sessions: [
    { username: "Cust1", service: "pppoe", address: "10.20.0.242" }] } };
  const fromProber = await svc.getCustomerRemoteState(
    mockDb({ session: staleRow }).query, 1, 7, { proberSnapshot: prober });
  assert.equal(fromProber.liveIp, "10.20.0.242");
  assert.equal(fromProber.liveIpSource, "prober");
  assert.equal(fromProber.online, true);

  // Prober online with a session list is authoritative: absent = offline,
  // even if a fresh DB row exists.
  const absent = await svc.getCustomerRemoteState(mockDb().query, 1, 7,
    { proberSnapshot: { state: "online", data: { sessions: [] } } });
  assert.equal(absent.online, false);
  assert.equal(absent.liveIp, null);

  // No prober data: fresh DB row works, stale row does not.
  const fresh = await svc.getCustomerRemoteState(mockDb({
    session: { address: "10.20.0.242", received_at: new Date(Date.now() - 2 * 60 * 1000) }
  }).query, 1, 7, { proberSnapshot: null });
  assert.equal(fresh.liveIp, "10.20.0.242");
  assert.equal(fresh.liveIpSource, "pppoe_live_sessions");
  const stale = await svc.getCustomerRemoteState(
    mockDb({ session: staleRow }).query, 1, 7, { proberSnapshot: null });
  assert.equal(stale.online, false);
  assert.equal(stale.liveIp, null);
});

test("auto-detect: priority order, https mapping, cache write, manual wins", async () => {
  assert.deepEqual(svc.CANDIDATE_PORTS, [80, 8080, 8888, 8081, 8000, 443, 8443, 88]);
  assert.equal(svc.protocolForPort(443), "https");
  assert.equal(svc.protocolForPort(8443), "https");
  assert.equal(svc.protocolForPort(8080), "http");
  const found = await svc.detectRemotePort({
    ip: "10.20.0.5",
    probeFn: async (ip, port) => [8888, 80].includes(port)
  });
  assert.deepEqual(found, { port: 80, protocol: "http", method: "local" });

  // Blank manual port -> detect 8443 https and cache it (detected columns).
  const db1 = mockDb({ customer: { id: 7, username: "cust1", status: "active",
    router_remote_port: null, router_remote_protocol: "http", router_brand: null } });
  const target = await svc.resolveAccessTarget({
    query: db1.query, tenantId: 2, customerId: 7, proberSnapshot: null,
    probeFn: async (ip, port) => port === 8443
  });
  assert.equal(target.directUrl, "https://10.20.0.5:8443");
  assert.equal(target.portSource, "detected");
  assert.equal(target.detected, true);
  const cacheWrite = db1.calls.find((c) => /router_remote_detected_port=\$1/.test(c.sql));
  assert.ok(cacheWrite);
  assert.deepEqual(cacheWrite.params, [8443, "https", 7, 2]);
  assert.doesNotMatch(cacheWrite.sql, /SET router_remote_port=/);

  // Manual port reachable -> used as-is, no detection, no cache write.
  const db2 = mockDb();
  const manual = await svc.resolveAccessTarget({
    query: db2.query, tenantId: 1, customerId: 7, proberSnapshot: null,
    probeFn: async (ip, port) => port === 8080
  });
  assert.equal(manual.directUrl, "http://10.20.0.5:8080");
  assert.equal(manual.portSource, "manual");
  assert.equal(manual.detected, false);
  assert.ok(!db2.calls.some((c) => /UPDATE customers/.test(c.sql)));

  // Manual port unreachable -> falls through to auto-detection.
  const db3 = mockDb();
  const fallback = await svc.resolveAccessTarget({
    query: db3.query, tenantId: 1, customerId: 7, proberSnapshot: null,
    probeFn: async (ip, port) => port === 80
  });
  assert.equal(fallback.port, 80);
  assert.equal(fallback.detected, true);

  // Cached detected port is reused without re-scanning candidates.
  const probed = [];
  const db4 = mockDb({ customer: { id: 7, username: "cust1", status: "active",
    router_remote_port: null, router_remote_protocol: "http", router_brand: null,
    router_remote_detected_port: 8888, router_remote_detected_protocol: "http" } });
  const cached = await svc.resolveAccessTarget({
    query: db4.query, tenantId: 1, customerId: 7, proberSnapshot: null,
    probeFn: async (ip, port) => { probed.push(port); return port === 8888; }
  });
  assert.equal(cached.directUrl, "http://10.20.0.5:8888");
  assert.equal(cached.portSource, "detected");
  assert.deepEqual(probed, [8888]);
});

test("auto-detect: MikroTik fetch fallback when local probe cannot reach", async () => {
  const fetched = [];
  const found = await svc.detectRemotePort({
    ip: "10.20.0.5",
    probeFn: async () => false,
    mikrotik: { probeHttpViaFetch: async ({ port }) => { fetched.push(port); return port === 8081; } }
  });
  assert.deepEqual(found, { port: 8081, protocol: "http", method: "mikrotik-fetch" });
  assert.deepEqual(fetched, [80, 8080, 8888, 8081]); // serial, priority order
  const mt = read("services/mikrotikService.js");
  assert.match(mt, /probeHttpViaFetch/);
  assert.match(mt, /\/tool\/fetch/);
  assert.match(mt, /check-certificate/);
});

test("no port responds: clear 409 with live IP; offline disabled state", async () => {
  await assert.rejects(
    svc.resolveAccessTarget({
      query: mockDb().query, tenantId: 1, customerId: 7, proberSnapshot: null,
      probeFn: async () => false
    }),
    (err) => err.code === "ROUTER_REMOTE_NO_PORT" && err.statusCode === 409
      && err.liveIp === "10.20.0.5" && /online at 10\.20\.0\.5/.test(err.message)
      && /Remote Web Management is not responding/.test(err.message));
  await assert.rejects(
    svc.resolveAccessTarget({
      query: mockDb({ session: null }).query, tenantId: 1, customerId: 7,
      proberSnapshot: null, probeFn: async () => true
    }),
    (err) => err.code === "CUSTOMER_OFFLINE");
  const js = read("public/js/router-remote.js");
  assert.match(js, /accessBtn\.disabled = !online/);
  assert.match(js, /tempBtn\.disabled = !online/);
  assert.match(js, /router_remote_no_port/);
  assert.match(js, /win\.close\(\)/);
  assert.match(js, /router_remote_lan_hint/);
  assert.match(js, /\/access/);
});

test("temp link: random unused public port, detected target port", async () => {
  assert.equal(svc.pickRandomFreePort({ start: 1075, end: 1077 }, [1076], () => 1), 1077);
  assert.equal(svc.pickRandomFreePort({ start: 1075, end: 1077 }, [1076], () => 0), 1075);
  assert.equal(svc.pickRandomFreePort({ start: 1075, end: 1075 }, [1075], () => 0), null);
  const created = [];
  const mikrotik = {
    createTempDstNat: async (args) => { created.push(args); return { id: "*1" }; },
    removeTempDstNat: async () => ({ removed: 1 })
  };
  const db = mockDb({
    usedPorts: [],
    router: { id: 3, router_name: "Main", public_access_host: "103.1.2.3", temp_forward_port_range: "1075-1076" },
    customer: { id: 7, username: "cust1", status: "active",
      router_remote_port: null, router_remote_protocol: "http", router_brand: null }
  });
  const forward = await svc.createTempForward({
    query: db.query, tenantId: 1, customerId: 7, mikrotik, proberSnapshot: null,
    probeFn: async (ip, port) => port === 8888,
    randomInt: () => 1 // second free port, not the sequential first
  });
  assert.equal(forward.publicPort, 1076);
  assert.equal(forward.targetPort, 8888);
  assert.equal(created[0].targetIp, "10.20.0.5");
  assert.equal(created[0].targetPort, 8888);
});

test("UI: top action buttons + temp modal, no bottom card section", () => {
  const js = read("public/js/router-remote.js");
  assert.match(js, /customer360-action-dock/);
  assert.match(js, /accessRouterBtn/);
  assert.match(js, /tempLinkBtn/);
  assert.match(js, /access_via_remote_management/);
  assert.match(js, /manage_customer_router/);
  assert.match(js, /tempLinkModal/);
  assert.match(js, /router_remote_close_now/);
  assert.match(js, /router_remote_not_configured/);
  assert.doesNotMatch(js, /routerRemoteCard/);
  assert.doesNotMatch(js, /Save remote settings|router_remote_save"/);
  const profile = read("views/customer-profile.ejs");
  assert.doesNotMatch(profile, /routerRemoteCard|Router Remote Access/);
  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  for (const key of ["router_remote_access_router", "router_remote_temp_link_short",
    "router_remote_no_port", "router_remote_lan_hint", "router_remote_detecting"]) {
    assert.ok(en[key] && bn[key], key);
  }
});

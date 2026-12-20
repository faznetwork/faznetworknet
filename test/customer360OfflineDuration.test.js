'use strict';
// Customer 360 offline duration: how long a customer has been offline.
// The 360 modal shows "Offline · 2h 15m" from customers.last_seen_at — the
// last time the PPPoE live-session ingest observed the username online.
// Rules pinned here:
//  - last_seen_at is stamped ONLY for usernames present in a real session
//    snapshot (ingestLiveSessions, or the background prober now the collector
//    is dead); a disconnected user keeps their stamp.
//  - resolveCustomer360 / profile() / getCustomerLiveSession return
//    live.lastSeenAt when offline, and null (plain "Offline") when the
//    customer has never been seen online — no timestamp is ever invented.
//  - The 3-minute freshness rule for the ONLINE decision is unchanged.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

function recorder() {
  return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

function loadModule(file, intercepts) {
  const original = Module._load;
  delete require.cache[file];
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === file && Object.prototype.hasOwnProperty.call(intercepts, request)) return intercepts[request];
    return original.call(this, request, parent, isMain);
  };
  try { return require(file); }
  finally { Module._load = original; }
}

const TWO_HOURS_15_AGO = new Date(Date.now() - (2 * 60 + 15) * 60 * 1000);
const CUSTOMER_OFFLINE = {
  id: 25, username: "10015", full_name: "Prodip Debnath", phone: "01716675195",
  email: null, whatsapp_phone: null, telegram_link: null, facebook_link: null,
  alternative_phone: null, nid: null, installation_address: null, area_zone: null,
  connection_date: "2026-10-01", distribution_box: null, fiber_box: null,
  fiber_drop_core: null, onu_serial: null, remarks: null, password: "secret123",
  remote_address: null, billing_cycle: "monthly", billing_duration_days: null,
  billing_expiry_override: false, billing_status: "paid",
  last_disconnect_reason: null, last_seen_at: TWO_HOURS_15_AGO,
  pop_id: null, router_id: null, status: "active",
  expiration_date: "2026-12-05", package_name: "45 Mbps", profile: "45 Mbps",
  monthly_bill: "500.00", paid_until: "2026-12-05", router_mac: null, caller_id: null
};
const CUSTOMER_NEVER_SEEN = { ...CUSTOMER_OFFLINE, last_seen_at: null };
const SECRET_10015 = {
  username: "10015", profile: "45 Mbps", password: "secret123", disabled: false,
  remote_address: null, caller_id: null, comment: "EXP: 2026-12-06",
  service: "pppoe", expiry_date: "2026-12-05", status: "active"
};
const PACKAGES_PG = [
  { id: 40, name: "45 Mbps", profilename: "45 Mbps", poolname: "100 Mbps", price: "500.00", durationmonths: 1, ratelimit: null, remoteaddress: "100 Mbps" },
  { id: 41, name: "80 Mbps", profilename: "80 Mbps", poolname: "150 Mbps", price: "650.00", durationmonths: 1, ratelimit: null, remoteaddress: "150 Mbps" }
];
const PAYMENTS = [{ trx_id: "TX123", amount: "500.00", method: "cash", created_at: new Date("2026-11-26T02:56:12Z"), status: "PAID" }];
const PROBER_SESSION_10015 = { username: "10015", address: "10.20.0.238", uptime: "2h40m10s", callerId: "BC:E0:01:AF:F7:C7", service: "pppoe", bytesIn: "1769565", bytesOut: "25468" };

function checkingSnapshot() {
  return { state: "checking", online: null, lastSeenAt: null, data: null };
}
function offlineSnapshot() {
  return { state: "online", online: true, lastSeenAt: new Date().toISOString(), data: { sessions: [] } };
}
function onlineSnapshot() {
  return { state: "online", online: true, lastSeenAt: new Date().toISOString(), data: { sessions: [PROBER_SESSION_10015] } };
}

function loadCustomerController(fixture) {
  const f = fixture || {};
  const db = {
    async query(sql) {
      if (sql.includes("FROM pppoe_live_sessions")) return { rows: f.candidate ? [f.candidate] : [] };
      if (sql.includes("FROM pppoe_users")) return { rows: f.secret ? [f.secret] : [] };
      if (sql.includes("FROM customers")) return { rows: f.customer ? [f.customer] : [] };
      if (sql.includes("FROM ip_pools")) return { rows: f.pools || [] };
      if (sql.includes("FROM packages")) return { rows: f.packages || [] };
      if (sql.includes("FROM transactions")) return { rows: f.payments || [] };
      if (sql.includes("FROM pops")) return { rows: [] };
      return { rows: [] };
    }
  };
  const mikrotik = new Proxy({}, {
    get(target, prop) {
      return (...args) => { throw new Error("360 display path must not call the router (" + String(prop) + ")"); };
    }
  });
  const prober = { getRouterStatusSnapshot() { return f.snapshot || checkingSnapshot(); } };
  const file = path.resolve(__dirname, "../controllers/customerController.js");
  return loadModule(file, { "../db": db, "../services/mikrotikService": mikrotik, "../services/routerStatusProber": prober });
}

function profileReq() { return { params: { id: "10015" }, tenantScope: { global: true } }; }
function liveReq() { return { params: { id: "10015" }, tenantScope: { global: true } }; }
function oldProfileReq() { return { query: { username: "10015" }, tenantScope: { global: true } }; }

// ---------------- resolveCustomer360 (via getCustomerProfileById) ----------------
test("360 profile reports offline + lastSeenAt from customers.last_seen_at when the customer is offline", async () => {
  const controller = loadCustomerController({
    customer: CUSTOMER_OFFLINE, secret: SECRET_10015, packages: PACKAGES_PG,
    payments: PAYMENTS, candidate: null, snapshot: offlineSnapshot()
  });
  const res = recorder();
  await controller.getCustomerProfileById(profileReq(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.live.status, "offline");
  assert.equal(res.body.live.online, false);
  assert.equal(new Date(res.body.live.lastSeenAt).getTime(), TWO_HOURS_15_AGO.getTime());
});

test("360 profile returns lastSeenAt null (plain Offline) when the customer was never seen online", async () => {
  const controller = loadCustomerController({
    customer: CUSTOMER_NEVER_SEEN, secret: SECRET_10015, packages: PACKAGES_PG,
    payments: PAYMENTS, candidate: null, snapshot: offlineSnapshot()
  });
  const res = recorder();
  await controller.getCustomerProfileById(profileReq(), res);
  assert.equal(res.body.live.status, "offline");
  assert.equal(res.body.live.lastSeenAt, null);
});

test("360 profile keeps the online decision on the 3-minute freshness rule, lastSeenAt present", async () => {
  const controller = loadCustomerController({
    customer: CUSTOMER_OFFLINE, secret: SECRET_10015, packages: PACKAGES_PG,
    payments: PAYMENTS, candidate: null, snapshot: onlineSnapshot()
  });
  const res = recorder();
  await controller.getCustomerProfileById(profileReq(), res);
  assert.equal(res.body.live.status, "online");
  assert.equal(res.body.live.online, true);
  assert.ok(res.body.live.lastSeenAt);
});

// ---------------- older profile() used by the admin 360 modal ----------------
test("older profile() reports offline + lastSeenAt from the customer row", async () => {
  const controller = loadCustomerController({
    customer: CUSTOMER_OFFLINE, secret: SECRET_10015, packages: PACKAGES_PG,
    payments: PAYMENTS, candidate: null, snapshot: offlineSnapshot()
  });
  const res = recorder();
  await controller.profile(oldProfileReq(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.live.online, false);
  assert.equal(new Date(res.body.live.lastSeenAt).getTime(), TWO_HOURS_15_AGO.getTime());
});

// ---------------- getCustomerLiveSession ----------------
test("live-session endpoint reports offline + lastSeenAt when the customer is offline", async () => {
  const controller = loadCustomerController({
    customer: CUSTOMER_OFFLINE, secret: SECRET_10015, packages: PACKAGES_PG,
    payments: PAYMENTS, candidate: null, snapshot: offlineSnapshot()
  });
  const res = recorder();
  await controller.getCustomerLiveSession(liveReq(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.live.online, false);
  assert.equal(new Date(res.body.live.lastSeenAt).getTime(), TWO_HOURS_15_AGO.getTime());
});

test("live-session endpoint returns lastSeenAt null when never seen online", async () => {
  const controller = loadCustomerController({
    customer: CUSTOMER_NEVER_SEEN, secret: SECRET_10015, packages: PACKAGES_PG,
    payments: PAYMENTS, candidate: null, snapshot: offlineSnapshot()
  });
  const res = recorder();
  await controller.getCustomerLiveSession(liveReq(), res);
  assert.equal(res.body.live.online, false);
  assert.equal(res.body.live.lastSeenAt, null);
});

// ---------------- ingestLiveSessions stamps last_seen_at ----------------
function loadPppoeController(recorded) {
  const client = {
    async query(sql, params) {
      recorded.push({ sql: String(sql).replace(/\s+/g, " ").trim(), params: params || [] });
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  const db = {
    getPool() { return { async connect() { return client; } }; },
    async query() { return { rows: [] }; },
    async withTransaction(fn) { return fn(client); }
  };
  const file = path.resolve(__dirname, "../controllers/pppoeController.js");
  return loadModule(file, {
    "../db": db,
    "./customerController": {},
    "../services/mikrotikService": {},
    "../utils/auditLogger": { logAuditAction: async () => {}, getAdminId: () => null, getIpAddress: () => "" },
    "../utils/activeSessionMatching": { normalizeUsername: (v) => String(v || "").trim(), createActiveSessionMap: () => new Map(), findActiveSession: () => null },
    "../utils/billingStatus": { evaluateCustomerBillingStatus: () => ({ status: "paid" }) }
  });
}

function ingestReq(sessions) {
  return { body: { sessions, count: sessions.length }, get: () => "" };
}

test("ingest stamps last_seen_at for every observed session and nobody else", async () => {
  const recorded = [];
  const controller = loadPppoeController(recorded);
  const ingest = controller.syncSessions[1];
  assert.equal(typeof ingest, "function");
  const res = recorder();
  const tenantContext = require("../services/tenantContext");
  await tenantContext.runWithTenant(1, () => ingest(ingestReq([
    { username: "10015", address: "10.20.0.238", uptime: "2h40m", service: "pppoe", bytesIn: 100, bytesOut: 200, callerId: "BC:E0:01:AF:F7:C7" },
    { username: "10016", address: "10.20.0.239", uptime: "1h", service: "pppoe", bytesIn: 0, bytesOut: 0, callerId: null }
  ]), res));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  const stamps = recorded.filter((q) => q.sql.includes("SET last_seen_at=NOW()"));
  assert.equal(stamps.length, 2);
  assert.deepEqual(stamps.map((q) => q.params[0]).sort(), ["10015", "10016"]);
  const deletes = recorded.filter((q) => q.sql === "DELETE FROM pppoe_live_sessions");
  assert.equal(deletes.length, 1);
  const inserts = recorded.filter((q) => q.sql.includes("INSERT INTO pppoe_live_sessions"));
  assert.equal(inserts.length, 2);
});

test("ingest with an empty snapshot stamps nobody", async () => {
  const recorded = [];
  const controller = loadPppoeController(recorded);
  const res = recorder();
  const tenantContext = require("../services/tenantContext");
  await tenantContext.runWithTenant(1, () => controller.syncSessions[1](ingestReq([]), res));
  assert.equal(res.statusCode, 200);
  const stamps = recorded.filter((q) => q.sql.includes("SET last_seen_at=NOW()"));
  assert.equal(stamps.length, 0);
});

test("ingest fails closed with 503 and writes nothing when no tenant is resolved", async () => {
  const recorded = [];
  const controller = loadPppoeController(recorded);
  const res = recorder();
  // No runWithTenant here: the push arrived on a host the resolver did not
  // attribute to any tenant. The old raw-pool fallback would have wiped
  // every tenant's live sessions and stored the snapshot as tenant 1.
  await controller.syncSessions[1](ingestReq([
    { username: "10015", address: "10.20.0.238", uptime: "2h40m", service: "pppoe", bytesIn: 100, bytesOut: 200, callerId: null }
  ]), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.success, false);
  assert.equal(recorded.length, 0, "no DELETE/INSERT may run without a tenant");
});

// ---------------- full 360 page (views/customer-profile.ejs) ----------------
// The full page is a SEPARATE template from the admin.ejs modal and was missed
// by the first fix: its own api() aborted at 8s and it rendered plain "Offline"
// with no duration. These tests pin the full-page fix: 30s profile/live
// fetches, the same formatOfflineDuration helper, and "Offline · 2h 15m" in
// the Real-time Session card, the live poll, and the hero line.
const fs = require("node:fs");
const FULL_PAGE = fs.readFileSync(path.resolve(__dirname, "../views/customer-profile.ejs"), "utf8");

function extractHelper(source, name) {
  const start = source.indexOf(`const ${name}=`);
  assert.ok(start >= 0, `${name} helper missing from customer-profile.ejs`);
  let i = source.indexOf("=>", start);
  assert.ok(i >= 0);
  i = source.indexOf("{", i);
  let depth = 0;
  for (let j = i; j < source.length; j++) {
    if (source[j] === "{") depth++;
    else if (source[j] === "}") { depth--; if (depth === 0) return source.slice(start, j + 1); }
  }
  throw new Error(`could not extract ${name}`);
}

function loadFullPageFormat() {
  const code = extractHelper(FULL_PAGE, "formatOfflineDuration");
  return new Function(`${code}; return formatOfflineDuration;`)();
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

test("full page api() accepts an options timeout and keeps the 8000 default", () => {
  assert.ok(FULL_PAGE.includes("Number(o.timeout)>0?Number(o.timeout):8000"));
  assert.ok(FULL_PAGE.includes("Request timed out after '+(timeoutMs/1000)+' seconds.'"));
});

test("full page profile + live-session + wallet-adjust fetches use timeout:30000 and nothing else does", () => {
  assert.ok(FULL_PAGE.includes("'/profile',{timeout:30000}"));
  assert.ok(FULL_PAGE.includes("'/live-session',{timeout:30000}"));
  // The wallet adjust is a write (DB transaction + audit log), same 30s cap as
  // the modal's adjust call; the wallet refresh after it uses the 8s default.
  assert.ok(FULL_PAGE.includes("body:JSON.stringify({type,amount,note}),timeout:30000}"));
  assert.equal(countOccurrences(FULL_PAGE, "timeout:30000"), 3);
});

test("full page formatOfflineDuration matches the modal helper", () => {
  const fmt = loadFullPageFormat();
  const ago = (mins) => new Date(Date.now() - mins * 60 * 1000).toISOString();
  assert.equal(fmt(ago(2 * 60 + 15)), "2h 15m");
  assert.equal(fmt(ago(3 * 24 * 60 + 4 * 60)), "3d 4h");
  assert.equal(fmt(ago(45)), "45m");
  assert.equal(fmt(new Date(Date.now() - 30 * 1000).toISOString()), "just now");
  assert.equal(fmt(null), "");
  assert.equal(fmt(""), "");
  assert.equal(fmt("not-a-date"), "");
  assert.equal(fmt(new Date(Date.now() + 60 * 1000).toISOString()), "");
});

test("full page renders offline duration in session card, live poll and hero", () => {
  assert.ok(FULL_PAGE.includes("offlineText()+' · IP '"), "hero line");
  assert.equal(countOccurrences(FULL_PAGE, "$('uptime').textContent=online?(l.uptime||'Connected'):offlineText();"), 2, "render + poll uptime");
  assert.equal(countOccurrences(FULL_PAGE, "offlineText()+' · no active PPPoE session'"), 2, "render + poll trafficStatus");
});

test("full page offlineText falls back to plain Offline when lastSeenAt is null", () => {
  const start = FULL_PAGE.indexOf("const offlineText=");
  assert.ok(start >= 0, "offlineText helper missing");
  const helper = FULL_PAGE.slice(start, FULL_PAGE.indexOf("};", start) + 2);
  assert.ok(helper.includes("state?.live?.lastSeenAt"));
  assert.ok(helper.includes("'Offline · '+d"));
  assert.ok(helper.includes("return d?'Offline · '+d:'Offline'"));
});

// ---------------- prober stamps last_seen_at (collector is dead) ----------------
// The external session collector last pushed 2026-10-24, so pppoe_live_sessions
// is stale and ingestLiveSessions never runs. The background prober is now the
// only live source: after each successful poll it stamps last_seen_at for every
// username in its live session snapshot. Best-effort: a DB failure only logs.
function loadProber(fakeDb) {
  const file = path.resolve(__dirname, "../services/routerStatusProber.js");
  return loadModule(file, { "../db": fakeDb });
}

function fakeProberDb(recorded, failWith) {
  return {
    async query(sql, params) {
      recorded.push({ sql: String(sql).replace(/\s+/g, " ").trim(), params: params || [] });
      if (failWith) throw new Error(failWith);
      return { rows: [], rowCount: 0 };
    }
  };
}

function fakeProberClient(sessions) {
  return {
    async getSystemResources() { return { uptime: "1d", cpuLoad: 5 }; },
    async getInterfaces() { return []; },
    async getActiveSessions() { return sessions; },
    async testConnection() { return { ok: true }; },
    async close() {}
  };
}

const PROBER_SESSIONS = [
  { username: " 10015 ", address: "10.20.0.238", uptime: "2h40m", service: "pppoe" },
  { username: "10016", address: "10.20.0.239", uptime: "1h", service: "pppoe" },
  { username: "10015", address: "10.20.0.240", uptime: "5m", service: "pppoe" },
  { username: "", address: "10.20.0.241", uptime: "1m", service: "pppoe" },
  { username: "radius-user", address: "10.20.0.242", uptime: "1m", service: "hotspot" }
];

test("prober extractSessionUsernames trims, lowercases, dedupes and keeps PPPoE only", () => {
  const prober = loadProber(fakeProberDb([], null));
  assert.deepEqual(prober.extractSessionUsernames(PROBER_SESSIONS), ["10015", "10016"]);
  assert.deepEqual(prober.extractSessionUsernames(null), []);
  assert.deepEqual(prober.extractSessionUsernames("nope"), []);
  assert.deepEqual(prober.extractSessionUsernames([]), []);
});

test("prober stamp writes one batched UPDATE, never NULL, never DELETE", async () => {
  const recorded = [];
  const prober = loadProber(fakeProberDb(recorded, null));
  const result = await prober.stampCustomerLastSeen(["10015", " 10016 ", "10015"]);
  assert.equal(result.stamped, 2);
  assert.equal(result.skipped, false);
  assert.equal(recorded.length, 1);
  assert.ok(recorded[0].sql.includes("SET last_seen_at = NOW()"));
  assert.ok(recorded[0].sql.includes("LOWER(BTRIM(username)) = ANY($1)"));
  assert.ok(!recorded[0].sql.includes("last_seen_at = NULL"));
  assert.ok(!recorded[0].sql.includes("DELETE"));
  assert.deepEqual(recorded[0].params, [["10015", "10016"]]);
});

test("prober stamp with an empty snapshot makes no DB call", async () => {
  const recorded = [];
  const prober = loadProber(fakeProberDb(recorded, null));
  const result = await prober.stampCustomerLastSeen([]);
  assert.equal(result.stamped, 0);
  assert.equal(recorded.length, 0);
  const result2 = await prober.stampCustomerLastSeen(prober.extractSessionUsernames(null));
  assert.equal(result2.stamped, 0);
  assert.equal(recorded.length, 0);
});

test("prober stamp swallows a DB failure instead of throwing", async () => {
  const recorded = [];
  const prober = loadProber(fakeProberDb(recorded, "connection refused"));
  const result = await prober.stampCustomerLastSeen(["10015"]);
  assert.equal(result.stamped, 0);
  assert.equal(result.skipped, true);
  assert.equal(recorded.length, 1);
});

test("probeOnce stamps last_seen_at from a successful poll and keeps the router online", async () => {
  const tenantContext = require("../services/tenantContext");
  await tenantContext.run(1, async () => {
    const recorded = [];
    const prober = loadProber(fakeProberDb(recorded, null));
    prober.startRouterStatusProber({ client: fakeProberClient(PROBER_SESSIONS), intervalMs: 3600000 });
    try {
      await prober.probeOnce();
      const snapshot = prober.getRouterStatusSnapshot();
      assert.equal(snapshot.state, "online");
      assert.ok(Array.isArray(snapshot.data.sessions));
      assert.equal(recorded.length, 1);
      assert.deepEqual(recorded[0].params, [["10015", "10016"]]);
    } finally {
      await prober.stopRouterStatusProber();
    }
  });
});

test("probeOnce with a failed session list stamps nothing but stays online", async () => {
  const tenantContext = require("../services/tenantContext");
  await tenantContext.run(1, async () => {
    const recorded = [];
    const client = fakeProberClient(null);
    client.getActiveSessions = async () => { throw new Error("session query failed"); };
    const prober = loadProber(fakeProberDb(recorded, null));
    prober.startRouterStatusProber({ client, intervalMs: 3600000 });
    try {
      await prober.probeOnce();
      assert.equal(prober.getRouterStatusSnapshot().state, "online");
      assert.equal(recorded.length, 0);
    } finally {
      await prober.stopRouterStatusProber();
    }
  });
});

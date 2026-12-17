"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const db = require("../db");
const mikrotikService = require("../services/mikrotikService");
const tenantContext = require("../services/tenantContext");
const hotspotController = require("../controllers/hotspotController");
const hotspotUserController = require("../controllers/hotspotUserController");
const { createHotspotExpirationCleanup, reconcileUnrecordedHotspotSales } = require("../jobs/hotspotExpirationCleanup");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(c) { this.statusCode = c; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    json(b) { this.body = b; return this; }
  };
}

test("1. Immediate expiry soft-delete: flips to status='deleted' on verified purge, stays pending when offline, never touches ip-binding", async () => {
  const calls = [];
  const database = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT id,username,status")) {
        return {
          rows: [{
            id: 501,
            username: "AA:BB:CC:DD:EE:11",
            mac_address: "AA:BB:CC:DD:EE:11",
            status: "active",
            expires_at: new Date("2026-10-10T00:00:00Z"),
            cleanup_status: "not_required"
          }]
        };
      }
      return { rows: [] };
    }
  };
  const routerOk = {
    async getHotspotExpirationSnapshot() { return { users: [], schedulerNames: [] }; },
    async cleanupExpiredHotspotUser() { return { verified: true, usersRemoved: 1 }; }
  };
  const runOk = createHotspotExpirationCleanup({
    db: database,
    mikrotikService: routerOk,
    logger: { log() {}, warn() {}, error() {} },
    now: () => new Date("2026-10-11T12:00:00Z")
  });
  const resOk = await runOk();
  assert.equal(resOk.expired, 1);
  assert.equal(resOk.removed, 1);
  assert.ok(
    calls.some(c => c.sql.includes("SET status='deleted'") && c.sql.includes("cleanup_status='completed'") && c.params[0] === 501),
    "expired voucher must immediately soft-delete after verified MikroTik purge"
  );
  assert.equal(calls.some(c => /DELETE\s+FROM\s+(?:hotspot_vouchers|hotspot_voucher_payments|transactions)/i.test(c.sql)), false);

  // Offline router keeps status='expired' + cleanup_status='pending'
  const offlineCalls = [];
  const offlineDb = {
    async query(sql, params = []) {
      offlineCalls.push({ sql, params });
      if (sql.startsWith("SELECT id,username,status")) {
        return {
          rows: [{
            id: 502,
            username: "AA:BB:CC:DD:EE:22",
            mac_address: "AA:BB:CC:DD:EE:22",
            status: "active",
            expires_at: new Date("2026-10-10T00:00:00Z"),
            cleanup_status: "not_required"
          }]
        };
      }
      return { rows: [] };
    }
  };
  const routerDown = {
    async getHotspotExpirationSnapshot() { throw new Error("Router unreachable"); },
    async cleanupExpiredHotspotUser() { throw new Error("Router unreachable"); }
  };
  const runOffline = createHotspotExpirationCleanup({
    db: offlineDb,
    mikrotikService: routerDown,
    logger: { log() {}, warn() {}, error() {} },
    now: () => new Date("2026-10-11T12:00:00Z")
  });
  const resDown = await runOffline();
  assert.equal(resDown.expired, 1);
  assert.equal(resDown.removed, 0);
  assert.equal(resDown.failed, 1);
  assert.equal(offlineCalls.some(c => c.sql.includes("SET status='deleted'") && c.params[0] === 502), false);
  assert.ok(offlineCalls.some(c => c.sql.includes("cleanup_status='pending'") && c.params.includes(502)));

  // Never touch /ip/hotspot/ip-binding
  const cleanupSrc = read("jobs/hotspotExpirationCleanup.js");
  assert.doesNotMatch(cleanupSrc, /ip-binding/i);
});

test("2. Hotspot Subscribers excludes expired immediately, removes Expired pill & Renew button/routes", async () => {
  const origQuery = db.query;
  const origSessions = mikrotikService.getActiveHotspotSessions;
  let capturedSql = "";
  const now = Date.now();
  db.query = async (sql) => {
    capturedSql = sql;
    return {
      rows: [
        { id: 1, username: "expired-row", status: "expired", expires_at: new Date(now - 60000).toISOString(), profile: "1Day" },
        { id: 2, username: "past-expiry-row", status: "active", expires_at: new Date(now - 5000).toISOString(), profile: "1Day" },
        { id: 3, username: "live-row", status: "active", expires_at: new Date(now + 600000).toISOString(), profile: "1Day" }
      ]
    };
  };
  mikrotikService.getActiveHotspotSessions = async () => [{ user: "live-row", address: "10.0.0.5", macAddress: "AA:BB:CC:DD:EE:03" }];
  try {
    const res = makeRes();
    await hotspotUserController.list({ query: { filter: "all" } }, res);
    assert.equal(res.statusCode, 200);
    assert.match(capturedSql, /NOT IN \('archived','deleted','expired'\)/);
    assert.match(capturedSql, /expires_at IS NULL OR expires_at > NOW\(\)/);
    assert.deepEqual(res.body.users.map(u => u.id), [3]);
    assert.equal(res.body.count, 1);

    // Admin manual renew returns 410 Gone
    const renewRes = makeRes();
    await hotspotController.manualRenew({ params: { id: "3" }, body: { profile: "1Day" } }, renewRes);
    assert.equal(renewRes.statusCode, 410);
    assert.equal(renewRes.body.code, "HOTSPOT_MANUAL_RENEW_DISABLED");
  } finally {
    db.query = origQuery;
    mikrotikService.getActiveHotspotSessions = origSessions;
  }

  // UI & routes check
  const ui = read("public/js/hotspot-users-clean.js");
  assert.doesNotMatch(ui, /count-expired|hs-filter-expired|freshRenewModal|freshRenewForm|freshProfileRenewBtn|btn-action-renew|\/api\/hotspot\/manual-renew/);
  const routes = read("routes/hotspotRoutes.js");
  assert.doesNotMatch(routes, /\/manual-renew|\/users\/:id\/renew/);
  assert.match(routes, /router\.delete\("\/server-profiles\/:name",controller\.deleteServerProfile\)/);
  const ctrl = read("controllers/hotspotController.js");
  assert.match(ctrl, /LOWER\(COALESCE\(last_known_mac,''\)\)=LOWER\(\$1\)/, "importFromMikrotik must check last_known_mac to prevent resurrecting deleted rows");
});

test("3. Server Profiles: DB master serves rows when MikroTik is offline, masks macAuthPassword, supports DB-first create & delete", async () => {
  const origQuery = db.query;
  const origGetSp = mikrotikService.getHotspotServerProfiles;
  const origCreateSp = mikrotikService.createHotspotServerProfile;
  const origDelSp = mikrotikService.deleteHotspotServerProfile;
  const origGetTenant = tenantContext.getCurrentTenantId;

  const store = [
    {
      id: 10, tenant_id: 2, name: "guest-hs", router_id: "*1",
      hotspot_address: "10.5.50.1", dns_name: "wifi.faz.net",
      html_directory: "hotspot", html_directory_override: "",
      login_by: "mac,http-chap", http_cookie_lifetime: "3d",
      http_proxy: "", smtp_server: "", mac_auth_password: "super-secret-password",
      ssl_certificate: "none", trial_uptime_limit: "", trial_uptime_reset: "",
      trial_user_profile: "", split_user_domain: false, use_radius: false,
      radius_accounting: false, radius_default_domain: "", radius_location_id: "",
      radius_location_name: "", radius_mac_format: "", radius_interim_update: "received",
      nas_port_type: "", rate_limit: "", sync_status: "synced"
    }
  ];

  tenantContext.getCurrentTenantId = () => 2;
  mikrotikService.getHotspotServerProfiles = async () => { throw new Error("Router offline"); };
  mikrotikService.createHotspotServerProfile = async () => { throw new Error("Router offline"); };
  mikrotikService.deleteHotspotServerProfile = async () => { throw new Error("Router offline"); };

  db.query = async (sql, params = []) => {
    if (sql.includes("SELECT * FROM hotspot_server_profiles WHERE tenant_id=$1")) {
      return { rows: store.filter(r => r.tenant_id === params[0]) };
    }
    if (sql.includes("SELECT id FROM hotspot_server_profiles WHERE tenant_id=$1")) {
      return { rows: store.filter(r => r.tenant_id === params[0] && r.name.toLowerCase() === String(params[1]).toLowerCase()) };
    }
    if (sql.includes("INSERT INTO hotspot_server_profiles")) {
      const row = {
        id: 11, tenant_id: params[0], name: params[1], router_id: params[2],
        hotspot_address: params[3], dns_name: params[4], html_directory: params[5],
        html_directory_override: params[6], login_by: params[7], http_cookie_lifetime: params[8],
        http_proxy: params[9], smtp_server: params[10], mac_auth_password: params[11],
        ssl_certificate: params[12], sync_status: params[26]
      };
      store.push(row);
      return { rows: [row] };
    }
    if (sql.includes("SELECT id,name,router_id FROM hotspot_server_profiles")) {
      const found = store.find(r => r.tenant_id === params[0] && r.name.toLowerCase() === String(params[1]).toLowerCase());
      return { rows: found ? [found] : [] };
    }
    if (sql.includes("DELETE FROM hotspot_server_profiles")) {
      const idx = store.findIndex(r => r.tenant_id === params[0] && r.name.toLowerCase() === String(params[1]).toLowerCase());
      if (idx >= 0) store.splice(idx, 1);
      return { rows: [] };
    }
    return { rows: [] };
  };

  try {
    // Offline GET returns panel DB rows with masked macAuthPassword
    const listRes = makeRes();
    await hotspotController.listServerProfiles({}, listRes);
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.success, true);
    assert.equal(listRes.body.offline, true);
    assert.equal(listRes.body.routerAvailable, false);
    assert.ok(listRes.body.routerSyncWarning);
    assert.equal(listRes.body.profiles.length, 1);
    assert.equal(listRes.body.profiles[0].macAuthPassword, "", "plaintext macAuthPassword must NEVER be returned in GET");
    assert.equal(listRes.body.profiles[0].hasMacAuthPassword, true);
    assert.equal(listRes.body.profiles[0].macAuthPasswordMasked, "••••••••");

    // Offline POST saves DB-first and returns routerSyncWarning
    const createRes = makeRes();
    await hotspotController.createServerProfile({
      body: { name: "cafe-hs", loginBy: ["mac", "http-chap"], hotspotAddress: "10.6.0.1", macAuthPassword: "secret2" }
    }, createRes);
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.body.success, true);
    assert.ok(createRes.body.routerSyncWarning);
    assert.equal(createRes.body.profile.macAuthPassword, "");
    assert.equal(createRes.body.profile.hasMacAuthPassword, true);

    // Offline DELETE deletes DB-first and returns routerSyncWarning
    const delRes = makeRes();
    await hotspotController.deleteServerProfile({ params: { name: "cafe-hs" } }, delRes);
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.body.success, true);
    assert.equal(delRes.body.deleted, true);
    assert.ok(delRes.body.routerSyncWarning);
    assert.equal(store.some(r => r.name === "cafe-hs"), false);

    // Built-in default profile cannot be deleted
    const defRes = makeRes();
    await hotspotController.deleteServerProfile({ params: { name: "default" } }, defRes);
    assert.equal(defRes.statusCode, 400);
  } finally {
    db.query = origQuery;
    mikrotikService.getHotspotServerProfiles = origGetSp;
    mikrotikService.createHotspotServerProfile = origCreateSp;
    mikrotikService.deleteHotspotServerProfile = origDelSp;
    tenantContext.getCurrentTenantId = origGetTenant;
  }

  // Schema, migration, tenantSqlScope, and UI wiring
  assert.match(read("db/schema.sql"), /CREATE TABLE IF NOT EXISTS hotspot_server_profiles/);
  assert.match(read("db/init.js"), /syncHotspotServerProfilesTable/);
  assert.match(read("services/tenantSqlScope.js"), /"hotspot_server_profiles"/);
  assert.ok(fs.existsSync(path.join(root, "db/migrations/20261217_hotspot_server_profiles.sql")));
  const spUi = read("public/js/hotspot-server-profiles.js");
  assert.match(spUi, /hs-delete-server-profile/);
  assert.match(spUi, /FazDirtySave\.attach/);
  assert.match(spUi, /FazDirtySave\.runAction/);
});

test("4. Profiles & Packages: panel-first delete works offline, voucher generation works offline from panel metadata", async () => {
  const origQuery = db.query;
  const origWithTx = db.withTransaction;
  const origDelProfile = mikrotikService.deleteHotspotProfile;
  const origGetProfiles = mikrotikService.getHotspotProfiles;
  const origGetTenant = tenantContext.getCurrentTenantId;

  let storedMeta = {
    "1-Day": { price: 20, rateLimit: "5M/5M", sharedUsers: 1, validityValue: 1, validityUnit: "days", validityLabel: "1 Day", limitBytesTotal: 0 }
  };

  tenantContext.getCurrentTenantId = () => 1;
  mikrotikService.deleteHotspotProfile = async () => { throw new Error("Router unreachable"); };
  mikrotikService.getHotspotProfiles = async () => { throw new Error("Router unreachable — must not be required for offline voucher gen"); };

  db.query = async (sql, params = []) => {
    if (sql.includes("SELECT value FROM app_settings WHERE key='hotspot_profile_metadata'")) {
      return { rows: [{ value: JSON.stringify(storedMeta) }] };
    }
    if (sql.includes("INSERT INTO app_settings") && sql.includes("hotspot_profile_metadata")) {
      storedMeta = JSON.parse(params[0]);
      return { rows: [] };
    }
    return { rows: [] };
  };
  db.withTransaction = async (cb) => cb({
    async query(sql, params = []) {
      if (sql.includes("INSERT INTO hotspot_vouchers")) {
        return { rows: [{ id: 801, username: params[0], password: params[1], profile: params[2], validity: params[3], price: params[4], status: "unused", batch_id: params[8] }] };
      }
      return { rows: [] };
    }
  });

  try {
    // Offline voucher generation succeeds using panel metadata without router
    const genRes = makeRes();
    await hotspotController.generate({
      body: { quantity: 2, profile: "1-Day", price: 20, charLength: 6 }
    }, genRes);
    assert.equal(genRes.statusCode, 201);
    assert.equal(genRes.body.success, true);
    assert.equal(genRes.body.count, 2);

    // Offline profile delete succeeds panel-first and returns routerSyncWarning
    const delRes = makeRes();
    await hotspotController.deleteProfile({ body: { name: "1-Day" } }, delRes);
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.body.success, true);
    assert.ok(delRes.body.routerSyncWarning);
    assert.equal(Object.prototype.hasOwnProperty.call(storedMeta, "1-Day"), false);
  } finally {
    db.query = origQuery;
    db.withTransaction = origWithTx;
    mikrotikService.deleteHotspotProfile = origDelProfile;
    mikrotikService.getHotspotProfiles = origGetProfiles;
    tenantContext.getCurrentTenantId = origGetTenant;
  }

  // Offline banner exists on Profiles & Packages UI
  const earlyJs = read("public/js/admin-app-early.js");
  assert.match(earlyJs, /hpRouterOfflineBanner/);
});

test("5. Audit fixes: portal-settings role guard, zero || 1 tenant fallbacks, awaited GL sale posting, advisory lock, script sync retry", () => {
  const serverSrc = read("server.js");
  assert.match(
    serverSrc,
    /app\.use\("\/api\/admin\/hotspot-portal-settings",requireAdmin,requireRole\(\["super_admin","tenant_admin","admin"\]\),require\("\.\/routes\/hotspotPortalSettingsRoutes"\)\)/
  );
  assert.match(serverSrc, /profileScriptSyncRetryTimer=setInterval/);

  const ctrlSrc = read("controllers/hotspotController.js");
  assert.doesNotMatch(ctrlSrc, /getCurrentTenantId\(\)\)\|\|1/);
  assert.match(ctrlSrc, /function requireTenantId\(\)/);

  const saleRecorderSrc = read("services/hotspotSaleRecorder.js");
  assert.match(saleRecorderSrc, /await gl\.postSafely\(/);
  assert.doesNotMatch(saleRecorderSrc, /void \(\(\)=>\{try\{const gl=require\("\.\/glService"\)/);

  const authCtrlSrc = read("controllers/hotspotAuthController.js");
  assert.match(authCtrlSrc, /for\(let attempt=0;attempt<2&&!recordedOk;attempt\+\+\)/);

  const cleanupSrc = read("jobs/hotspotExpirationCleanup.js");
  assert.match(cleanupSrc, /HOTSPOT_RETENTION_LOCK_KEY/);
  assert.match(cleanupSrc, /withRetentionLock\(/);
  assert.equal(typeof reconcileUnrecordedHotspotSales, "function");

  // Cache-busters bumped on edited frontend files
  const adminEjs = read("views/admin.ejs");
  assert.match(adminEjs, /admin-app-early\.js\?v=hotspot-hardening-20261217/);
  assert.match(adminEjs, /hotspot-users-clean\.js\?v=hotspot-audit-20261217/);
  assert.match(adminEjs, /hotspot-server-profiles\.js\?v=hotspot-audit-20261217/);
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const GB = 1024 ** 3;

function loadModule(file, mocks) {
  const resolved = path.resolve(root, file);
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return original.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = original;
  }
}

test("1. Notification retention runs sms_delivery_logs and email_outbox cleanup inside active tenant scope", async () => {
  const { scopeSqlForTenant } = require("../services/tenantSqlScope");
  const executed = [];
  let activeTenant = null;

  const fakeTenantContext = {
    forEachActiveTenant: async (fn) => {
      const results = [];
      for (const tid of [1, 2]) {
        activeTenant = tid;
        try {
          results.push({ tenantId: tid, ok: true, value: await fn(tid) });
        } finally {
          activeTenant = null;
        }
      }
      return results;
    }
  };
  const fakeDb = {
    query: async (sql) => {
      assert.ok(activeTenant !== null, "every retention query must run inside an active tenant context: " + sql);
      const scoped = scopeSqlForTenant(sql, activeTenant);
      assert.ok(scoped.includes(`tenant_id = ${activeTenant}`), "scoper must rewrite retention DELETE for tenant " + activeTenant);
      executed.push({ tenantId: activeTenant, sql });
      return { rowCount: 2, rows: [{ id: 1 }, { id: 2 }] };
    }
  };
  const ipdrService = require("../services/ipdrService");
  const origIpdrCleanup = ipdrService.cleanupExpiredIpdrLogs;
  ipdrService.cleanupExpiredIpdrLogs = async () => ({ retentionDays: 180, deleted: 1 });
  const job = loadModule("jobs/notificationHistoryCleanup.js", {
    "../db": fakeDb,
    "../services/tenantContext": fakeTenantContext
  });

  try {
    const summary = await job.runNotificationHistoryCleanup();
    assert.equal(summary.historyDeleted, 4);
    assert.equal(summary.terminalEmailJobsDeleted, 4);
    assert.equal(summary.ipdrDeleted, 2);
    assert.equal(executed.length, 4);
  } finally {
    ipdrService.cleanupExpiredIpdrLogs = origIpdrCleanup;
  }
});

test("2. MikroTik PPPoE interface matcher resolves RouterOS 7 suffixed <pppoe-user-1> without cross-user substring leaks", async () => {
  const { MikroTikService } = require("../services/mikrotikService");
  const svc = new MikroTikService();

  const interfaces = [
    { name: "<pppoe-ratanchandra854-1>", type: "pppoe-in", running: "true", "rx-byte": "2635754", "tx-byte": "85865606" },
    { name: "<pppoe-10010>", type: "pppoe-in", running: "true", "rx-byte": "999", "tx-byte": "888" },
    { name: "<pppoe-10010-1>", type: "pppoe-in", running: "true", "rx-byte": "777", "tx-byte": "666" },
    { name: "<pppoe-10006>", type: "pppoe-in", running: "true", "rx-byte": "12345", "tx-byte": "54321" }
  ];
  const byName = new Map(interfaces.map((r) => [r.name.toLowerCase(), r]));

  const ratan = svc._findPppoeInterfaceRow("ratanchandra854", "", interfaces, byName);
  assert.ok(ratan, "must match RouterOS 7 suffixed <pppoe-ratanchandra854-1>");
  assert.equal(ratan.name, "<pppoe-ratanchandra854-1>");

  const exact = svc._findPppoeInterfaceRow("10006", "", interfaces, byName);
  assert.equal(exact.name, "<pppoe-10006>");

  const nonMatch = svc._findPppoeInterfaceRow("1001", "", interfaces, byName);
  assert.equal(nonMatch, null, "username 1001 must NEVER match <pppoe-10010> or <pppoe-10010-1>");
});

test("3. Supavisor-safe jobLeaseService acquires, blocks concurrent owner, and releases by owner_token", async () => {
  const { acquireJobLease } = require("../services/jobLeaseService");
  const rows = new Map();
  const seenSql = [];
  const fakeDb = {
    query: async (sql, params = []) => {
      seenSql.push(sql);
      if (sql.includes("CREATE TABLE")) return { rows: [] };
      if (sql.includes("INSERT INTO job_leases")) {
        const [key, pid, token, ttlMs] = params;
        const existing = rows.get(key);
        if (!existing || existing.expiresAt < Date.now()) {
          rows.set(key, { pid, token, expiresAt: Date.now() + Number(ttlMs) });
          return { rows: [{ owner_token: token }] };
        }
        return { rows: [] };
      }
      if (sql.includes("DELETE FROM job_leases")) {
        const [key, token] = params;
        const existing = rows.get(key);
        if (existing && existing.token === token) rows.delete(key);
        return { rows: [] };
      }
      return { rows: [] };
    }
  };

  const first = await acquireJobLease(fakeDb, 20261222, { ttlMs: 60000 });
  assert.equal(first.acquired, true);

  const second = await acquireJobLease(fakeDb, 20261222, { ttlMs: 60000 });
  assert.equal(second.acquired, false, "second instance must be blocked while lease is active");

  await first.release();
  const third = await acquireJobLease(fakeDb, 20261222, { ttlMs: 60000 });
  assert.equal(third.acquired, true, "next tick acquires cleanly once released");
  await third.release();

  assert.ok(!seenSql.some((s) => /pg_try_advisory_lock|pg_advisory_unlock/i.test(s)));
});

test("4. Auto-FUP triggers for fup_override_mode='custom' even when package FUP is OFF, throttles + notifies, and fails closed without tenantId", async () => {
  const fup = require("../services/fupService");

  // Fail closed when tenantId is missing (zero || 1 fallback)
  await assert.rejects(
    () => fup.evaluateRows([], new Map(), { query: async () => ({ rows: [] }), router: {}, tenantId: null }),
    (err) => err && err.code === "INVALID_TENANT_ID"
  );

  const customRow = {
    id: "34",
    username: "10006",
    full_name: "Md Fozle Rabbi",
    phone: "01710415717",
    whatsapp_phone: "01710415717",
    status: "active",
    profile: "80 Mbps",
    pkg_profile_name: "80 Mbps",
    package_name: "80 Mbps",
    expiration_date: "2027-01-03",
    billing_cycle: "monthly",
    fup_enabled: false, // Package FUP is OFF
    fup_override_mode: "custom",
    fup_custom_cap_bytes: String(1 * GB),
    fup_custom_rate_limit: "20M/20M",
    fup_custom_throttle_profile: "10006-FUP",
    fup_custom_reset_mode: "daily",
    fup_custom_action_mode: "throttle",
    fup_throttled: false,
    fup_throttled_at: null,
    fup_active_profile: null,
    fup_warned_at: null,
    fup_warn_only_sent_at: null,
    fup_notice_sent_at: null,
    fup_cycle_bytes: "0",
    fup_cycle_start: "2026-12-18",
    fup_baseline_bytes: String(2 * GB),
    fup_baseline_cycle_start: "2026-12-18",
    fup_manual_forced: false
  };

  const routerCalls = [];
  const waCalls = [];
  const fakeRouter = {
    ensureFupProfile: async (d) => { routerCalls.push(["ensure", d.name, d.rateLimit]); return { name: d.name }; },
    changeSecretProfile: async (u, p) => { routerCalls.push(["secret", u, p]); },
    kickActiveUser: async (u) => { routerCalls.push(["kick", u]); return { kicked: true }; }
  };

  // Query handler simulating DB for evaluateFup (including string customer_id from node-pg)
  const dbQueries = [];
  const query = async (sql, params = []) => {
    dbQueries.push({ sql, params });
    if (sql.includes("FROM customers c")) return { rows: [customRow] };
    if (sql.includes("FROM customer_usage_daily")) {
      // Raw = 3.1 GB; baseline = 2.0 GB -> effective = 1.1 GB > 1.0 GB custom cap!
      return { rows: [{ customer_id: "34", usage_date: "2026-12-18", download_bytes: String(Math.round(3.1 * GB)), upload_bytes: "0" }] };
    }
    if (sql.includes("fup_warned_at=NOW()")) return { rows: [{ id: "34" }] };
    return { rows: [] };
  };

  const result = await fup.evaluateFup({
    query,
    router: fakeRouter,
    sendWhatsApp: async (m) => { waCalls.push(m); return { success: true }; },
    audit: async () => {},
    companyName: "FAZ NETWORK",
    today: "2026-12-18",
    tenantId: 2
  });

  assert.equal(result.throttled, 1, "custom FUP customer must be auto-throttled even when package FUP is OFF");
  assert.equal(result.warned, 1, "polite upgrade notification must be dispatched on auto-throttle");
  assert.deepEqual(routerCalls, [["ensure", "10006-FUP", "20M/20M"], ["secret", "10006", "10006-FUP"], ["kick", "10006"]]);
  assert.equal(waCalls.length, 1);
  assert.equal(waCalls[0].event, "fup_throttled");
  assert.equal(waCalls[0].to, "01710415717");
});

test("5. Multi-instance notice resilience: skipped local WhatsApp releases claim so WhatsApp-owning instance delivers once with zero re-kick", async () => {
  const fup = require("../services/fupService");
  const state = {
    id: 34,
    username: "10006",
    full_name: "Md Fozle Rabbi",
    phone: "01710415717",
    whatsapp_phone: "01710415717",
    status: "active",
    profile: "80 Mbps",
    pkg_profile_name: "80 Mbps",
    package_name: "80 Mbps",
    expiration_date: "2027-01-03",
    billing_cycle: "monthly",
    fup_enabled: false,
    fup_override_mode: "custom",
    fup_custom_cap_bytes: 1 * GB,
    fup_custom_rate_limit: "20M/20M",
    fup_custom_throttle_profile: "10006-FUP",
    fup_custom_reset_mode: "daily",
    fup_custom_action_mode: "throttle",
    fup_throttled: false,
    fup_throttled_at: null,
    fup_active_profile: null,
    fup_warned_at: null,
    fup_warn_only_sent_at: null,
    fup_notice_sent_at: null,
    fup_cycle_bytes: 0,
    fup_cycle_start: "2026-12-18",
    fup_baseline_bytes: 0,
    fup_baseline_cycle_start: null,
    fup_manual_forced: false
  };

  const query = async (sql, params = []) => {
    if (sql.includes("fup_warned_at=NOW()")) {
      if (state.fup_warned_at || state.fup_notice_sent_at) return { rows: [] };
      state.fup_warned_at = "2026-12-18T10:00:00Z";
      state.fup_notice_sent_at = "2026-12-18T10:00:00Z";
      return { rows: [{ id: 34 }] };
    }
    if (sql.includes("fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_notice_sent_at=NULL")) {
      state.fup_warned_at = null;
      state.fup_warn_only_sent_at = null;
      state.fup_notice_sent_at = null;
      return { rows: [] };
    }
    if (sql.includes("fup_throttled=TRUE")) {
      state.fup_throttled = true;
      state.fup_throttled_at = "2026-12-18T10:00:00Z";
      state.fup_active_profile = params[0];
      return { rows: [] };
    }
    return { rows: [] };
  };

  const routerCalls = [];
  const router = {
    ensureFupProfile: async (d) => { routerCalls.push(["ensure", d.name]); return { name: d.name }; },
    changeSecretProfile: async (u, p) => { routerCalls.push(["secret", u, p]); },
    kickActiveUser: async (u) => { routerCalls.push(["kick", u]); return { kicked: true }; },
    getSecretProfile: async () => ({ profile: "10006-FUP" })
  };

  // Instance A (local PC, WhatsApp not linked -> skipped: true): throttles customer, releases skipped notice claim
  const localRes = await fup.evaluateRows([state], new Map([[34, 2 * GB]]), {
    query,
    router,
    sendWhatsApp: async () => ({ success: false, skipped: true }),
    audit: async () => {},
    today: "2026-12-18",
    tenantId: 1,
    companyName: "FAZ NETWORK"
  });
  assert.equal(localRes.throttled, 1);
  assert.equal(localRes.warned, 0);
  assert.equal(state.fup_throttled, true);
  assert.equal(state.fup_notice_sent_at, null, "skipped WhatsApp must release notice claim for WhatsApp-owning instance");

  // Instance B (Render, WhatsApp linked): delivers the single notice with ZERO router kicks
  routerCalls.length = 0;
  const waSent = [];
  const renderRes = await fup.evaluateRows([state], new Map([[34, 2 * GB]]), {
    query,
    router,
    sendWhatsApp: async (m) => { waSent.push(m); return { success: true }; },
    audit: async () => {},
    today: "2026-12-18",
    tenantId: 1,
    companyName: "FAZ NETWORK"
  });
  assert.equal(renderRes.throttled, 0);
  assert.equal(renderRes.warned, 1, "WhatsApp-owning instance must deliver the pending throttle notice");
  assert.equal(waSent.length, 1);
  assert.deepEqual(routerCalls, [], "no duplicate router writes or kicks");

  // Pass 3: already delivered -> zero repeat messages
  const pass3 = await fup.evaluateRows([state], new Map([[34, 3 * GB]]), {
    query,
    router,
    sendWhatsApp: async (m) => { waSent.push(m); return { success: true }; },
    audit: async () => {},
    today: "2026-12-18",
    tenantId: 1,
    companyName: "FAZ NETWORK"
  });
  assert.equal(pass3.warned, 0);
  assert.equal(waSent.length, 1);
});

test("6. Apply FUP Now button is removed from Customer 360 UI, leaving Edit Customer FUP and Restore Full Speed", () => {
  const ejs = read("views/customer-profile.ejs");
  const js = read("public/js/customer-fup.js");

  assert.ok(!ejs.includes("fup360ApplyBtn"), "fup360ApplyBtn must be removed from Customer 360 template");
  assert.ok(!ejs.includes("Apply FUP Now"), "Apply FUP Now button label must be removed from Customer 360 template");
  assert.ok(ejs.includes("fup360EditBtn"), "Edit Customer FUP button must remain");
  assert.ok(ejs.includes("fup360RestoreBtn"), "Restore Full Speed button must remain");

  assert.ok(!js.includes("fup360ApplyBtn"), "customer-fup.js must not bind removed fup360ApplyBtn");
  assert.ok(!js.includes("/fup/apply"), "customer-fup.js must not call manual /fup/apply");
  assert.ok(js.includes("fup360RestoreBtn"), "customer-fup.js must keep Restore Full Speed handler");
});

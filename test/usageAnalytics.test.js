"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  resolveUsageRange,
  normalizeUsageQuery,
  buildUsageAnalyticsQuery,
  shapeUsageRow,
  summarizeUsageRows,
  buildUsageCsv
} = require("../controllers/reportController");

// 2026-12-11 22:32 Asia/Dhaka = 16:32 UTC the same day.
const NOW = new Date("2026-12-11T16:32:00Z");
// 2026-12-12 01:00 Asia/Dhaka = 2026-12-11 19:00 UTC (Dhaka already next day).
const DHAKA_NEXT_DAY = new Date("2026-12-11T19:00:00Z");

test("usage periods resolve against the Asia/Dhaka calendar date", () => {
  assert.deepEqual(resolveUsageRange({ period: "today" }, NOW),
    { period: "today", startDate: "2026-12-11", endDate: "2026-12-11" });
  assert.deepEqual(resolveUsageRange({ period: "yesterday" }, NOW),
    { period: "yesterday", startDate: "2026-12-10", endDate: "2026-12-10" });
  assert.deepEqual(resolveUsageRange({ period: "month" }, NOW),
    { period: "month", startDate: "2026-12-01", endDate: "2026-12-11" });
  assert.deepEqual(resolveUsageRange({ period: "30d" }, NOW),
    { period: "30d", startDate: "2026-11-12", endDate: "2026-12-11" });
  // UTC still says Dec 11, Dhaka says Dec 12: today must follow Dhaka.
  assert.equal(resolveUsageRange({ period: "today" }, DHAKA_NEXT_DAY).startDate, "2026-12-12");
  assert.equal(resolveUsageRange({}, NOW).period, "today");
  assert.equal(resolveUsageRange({ period: "bogus" }, NOW).period, "today");
});

test("custom usage period validates its dates", () => {
  assert.deepEqual(
    resolveUsageRange({ period: "custom", startDate: "2026-11-01", endDate: "2026-11-30" }, NOW),
    { period: "custom", startDate: "2026-11-01", endDate: "2026-11-30" });
  assert.match(resolveUsageRange({ period: "custom" }, NOW).error, /startDate and endDate/);
  assert.match(resolveUsageRange({ period: "custom", startDate: "2026-11-30", endDate: "2026-11-01" }, NOW).error,
    /must not be after/);
  assert.match(resolveUsageRange({ period: "custom", startDate: "2024-01-01", endDate: "2026-01-01" }, NOW).error,
    /366 days/);
});

test("normalizeUsageQuery defaults and clamps inputs", () => {
  const base = normalizeUsageQuery({}, 7);
  assert.equal(base.type, "pppoe");
  assert.equal(base.sort, "desc");
  assert.equal(base.format, "json");
  assert.equal(base.page, 1);
  assert.equal(base.limit, 50);
  assert.equal(base.tenantId, 7);
  assert.equal(base.popId, null);

  const hot = normalizeUsageQuery(
    { type: "hotspot", period: "month", sort: "asc", popId: "3", search: "  rahim ", limit: "9999", page: "2" }, 2);
  assert.equal(hot.type, "hotspot");
  assert.equal(hot.sort, "asc");
  assert.equal(hot.popId, 3);
  assert.equal(hot.search, "rahim");
  assert.equal(hot.limit, 200);
  assert.equal(hot.page, 2);

  assert.equal(normalizeUsageQuery({ popId: "abc" }, 1).popId, null);
  assert.equal(normalizeUsageQuery({ format: "csv" }, 1).limit, 10000);
});

test("PPPoE aggregation query is tenant-isolated on every joined table", () => {
  const opts = normalizeUsageQuery({ type: "pppoe", period: "month", popId: "5", search: "rahim" }, 9);
  const { sql, params } = buildUsageAnalyticsQuery(opts, { order: "desc", limit: 50, offset: 0 });
  assert.match(sql, /FROM customer_usage_daily u/);
  assert.match(sql, /JOIN customers c ON c\.id=u\.customer_id AND c\.tenant_id=\$1/);
  assert.match(sql, /LEFT JOIN pops p ON p\.id=c\.pop_id AND p\.tenant_id=\$1/);
  assert.match(sql, /FROM packages pk\s+WHERE pk\.tenant_id=\$1/);
  assert.match(sql, /pppoe_live_sessions s WHERE LOWER\(s\.username\)=LOWER\(c\.username\) AND s\.tenant_id=\$1/);
  assert.match(sql, /WHERE u\.tenant_id=\$1 AND u\.usage_date BETWEEN \$2::date AND \$3::date/);
  assert.match(sql, /SUM\(u\.download_bytes\)/);
  assert.match(sql, /SUM\(u\.upload_bytes\)/);
  assert.match(sql, /GROUP BY c\.id/);
  assert.match(sql, /ORDER BY total_bytes DESC/);
  assert.match(sql, /c\.pop_id=\$4/);
  assert.equal(params[0], 9);
  assert.equal(params[3], 5);
  assert.equal(params[4], "%rahim%");
  assert.equal(params[5], opts.today);
  assert.deepEqual(params.slice(6), [50, 0]);
});

test("Hotspot aggregation query is tenant-isolated and carries quota + POP binding", () => {
  const opts = normalizeUsageQuery({ type: "hotspot", period: "today" }, 4);
  const { sql, params } = buildUsageAnalyticsQuery(opts, { order: "asc" });
  assert.match(sql, /FROM hotspot_usage_daily u/);
  assert.match(sql, /JOIN hotspot_vouchers v ON v\.id=u\.voucher_id AND v\.tenant_id=\$1/);
  assert.match(sql, /FROM pop_hotspot_bindings b\s+WHERE b\.tenant_id=\$1 AND b\.hotspot_server=v\.server/);
  assert.match(sql, /LEFT JOIN pops p ON p\.id=hb\.pop_id AND p\.tenant_id=\$1/);
  assert.match(sql, /hotspot_usage_counters uc WHERE uc\.voucher_id=v\.id AND uc\.tenant_id=\$1/);
  assert.match(sql, /WHERE u\.tenant_id=\$1 AND u\.usage_date BETWEEN \$2::date AND \$3::date/);
  assert.match(sql, /quota_bytes/);
  assert.match(sql, /GROUP BY v\.id/);
  assert.match(sql, /ORDER BY total_bytes ASC/);
  assert.equal(params[0], 4);
});

test("daily and monthly aggregation shaping + KPI summary", () => {
  // Rows as the grouped SQL returns them (bigint sums may arrive as strings).
  const daily = [
    shapeUsageRow({ customer_id: 11, full_name: "Rahim Uddin", username: "rahim1", phone: "0171",
      package_name: "Home 500", profile: "45M", pop_id: 1, pop_name: "Main POP",
      download_bytes: "1073741824", upload_bytes: "107374182", total_bytes: "1181116006",
      active_days: 1, last_usage_date: "2026-12-11", is_online: true }, "pppoe"),
    shapeUsageRow({ customer_id: 12, full_name: "Karim", username: "karim2", phone: "",
      package_name: "Home 700", profile: "80M", pop_id: null, pop_name: null,
      download_bytes: 0, upload_bytes: 0, total_bytes: 0,
      active_days: 1, last_usage_date: "2026-12-11", is_online: false }, "pppoe")
  ];
  assert.equal(daily[0].download_bytes, 1073741824);
  assert.equal(daily[0].is_online, true);
  const daySummary = summarizeUsageRows(daily);
  assert.equal(daySummary.total_download_bytes, 1073741824);
  assert.equal(daySummary.total_upload_bytes, 107374182);
  assert.equal(daySummary.total_bytes, 1181116006);
  assert.equal(daySummary.active_consumers_count, 1);
  assert.equal(daySummary.top_consumer.username, "rahim1");

  const monthly = [
    shapeUsageRow({ voucher_id: 21, username: "AB12CD", customer_name: "Walk-in", phone: "0181",
      profile: "10GB", server: "hotspot1", pop_id: 2, pop_name: "Bazar POP", quota_bytes: "10737418240",
      download_bytes: "5368709120", upload_bytes: "536870912", total_bytes: "5905580032",
      active_days: 20, last_usage_date: "2026-12-11", is_online: false }, "hotspot")
  ];
  assert.equal(monthly[0].quota_bytes, 10737418240);
  assert.equal(monthly[0].active_days, 20);
  const monthSummary = summarizeUsageRows(monthly);
  assert.equal(monthSummary.total_bytes, 5905580032);
  assert.equal(monthSummary.top_consumer.username, "AB12CD");

  const empty = summarizeUsageRows([]);
  assert.equal(empty.total_bytes, 0);
  assert.equal(empty.top_consumer, null);
  assert.equal(empty.active_consumers_count, 0);
});

test("CSV export carries headers, rows and safe quoting", () => {
  const rows = [shapeUsageRow({ customer_id: 11, full_name: 'Rahim, "Boss" Uddin', username: "rahim1",
    phone: "0171", package_name: "Home 500", profile: "45M", pop_name: "Main POP",
    download_bytes: 100, upload_bytes: 50, total_bytes: 150, active_days: 3,
    last_usage_date: "2026-12-11", is_online: true }, "pppoe")];
  const csv = buildUsageCsv(rows, "pppoe");
  const lines = csv.trimEnd().split("\r\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^Customer ID,Customer Name,Username/);
  assert.ok(lines[1].includes('"Rahim, ""Boss"" Uddin"'));
  assert.ok(lines[1].endsWith(",Online"));

  const hotCsv = buildUsageCsv([shapeUsageRow({ voucher_id: 21, username: "AB12CD", customer_name: "",
    phone: "", profile: "10GB", server: "hotspot1", pop_name: null, quota_bytes: 0,
    download_bytes: 10, upload_bytes: 5, total_bytes: 15, active_days: 1,
    last_usage_date: "2026-12-11", is_online: false }, "hotspot")], "hotspot");
  assert.match(hotCsv.split("\r\n")[0], /Quota Bytes/);
  assert.ok(hotCsv.trimEnd().endsWith(",Offline"));
});

test("usage analytics route, sidebar entry, shortcuts and SPA registration exist", () => {
  const root = path.join(__dirname, "..");
  const routes = fs.readFileSync(path.join(root, "routes", "reportRoutes.js"), "utf8");
  assert.match(routes, /router\.get\("\/usage-analytics",usageReadable,reports\.usageAnalytics\)/);
  assert.match(routes, /requireRole\(\["super_admin","tenant_admin","admin","staff"\]\)/);

  const admin = (fs.readFileSync(path.join(root, "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  // Top item under Report in the sidebar.
  const reportMenu = admin.indexOf('data-key="menu_reports"');
  const usageLink = admin.indexOf('href="/admin/reports/usage"');
  const collectionLink = admin.indexOf('href="/admin/reports/collection"');
  assert.ok(reportMenu > 0 && usageLink > reportMenu && usageLink < collectionLink,
    "Usage Analytics must be the first Report submenu item");
  // SPA registration in all four router functions + loader.
  assert.ok(admin.includes("'/admin/reports/usage': { view: 'usage-analytics' }"));
  assert.ok(admin.includes("route.view === 'usage-analytics'"));
  assert.ok(admin.includes("normalized.view === 'usage-analytics'"));
  assert.ok(admin.includes("case 'usage-analytics': return callIfAvailable('loadUsageAnalyticsModule'"));
  assert.ok(admin.includes("window.loadUsageAnalyticsModule = async function"));
  assert.ok(admin.includes("/api/reports/usage-analytics?"));
  // Header shortcuts on All Customers and Hotspot Vouchers.
  assert.ok(admin.includes('href="/admin/reports/usage?type=pppoe"'));
  assert.ok(admin.includes('href="/admin/reports/usage?type=hotspot"'));

  const rbac = fs.readFileSync(path.join(root, "public", "js", "rbac-sidebar.js"), "utf8");
  assert.ok(rbac.includes("href!=='/admin/reports/usage'"), "staff keep only the usage report link");
});

test("usage analytics i18n keys exist in English and বাংলা with parity", () => {
  const root = path.join(__dirname, "..");
  const en = JSON.parse(fs.readFileSync(path.join(root, "public", "locales", "en.json"), "utf8"));
  const bn = JSON.parse(fs.readFileSync(path.join(root, "public", "locales", "bn.json"), "utf8"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  for (const key of ["usage_analytics", "usage_report", "usage_pppoe", "usage_hotspot",
    "usage_today", "usage_yesterday", "usage_this_month", "usage_last_30_days", "usage_custom",
    "usage_total_download", "usage_total_upload", "usage_combined", "usage_top_consumer",
    "usage_export_csv", "usage_total_used", "usage_quota"]) {
    assert.ok(en[key], "en missing " + key);
    assert.ok(bn[key], "bn missing " + key);
    assert.notEqual(en[key], bn[key], key + " must be translated");
  }
});

const {
  USAGE_POPS_SQL,
  fetchUsagePops,
  applyLiveOnlineStatus,
  enrichUsageOnline
} = require("../controllers/reportController");

test("deleted/inactive POPs never appear in Usage Analytics POP options", async () => {
  // Safe Delete POP hard-deletes the row; deactivated POPs keep status='inactive'.
  // The filter query must therefore require status='active' for this tenant,
  // matching GET /api/pops/options.
  assert.match(USAGE_POPS_SQL, /WHERE p\.tenant_id=\$1 AND p\.status='active'/);
  // Orphaned POPs of a deleted reseller (reseller_id NULL, preserved rows)
  // must not show: only a live reseller's POPs or the canonical direct POP.
  assert.match(USAGE_POPS_SQL, /r\.deleted_at IS NULL/);
  assert.match(USAGE_POPS_SQL, /r\.id IS NOT NULL OR \(p\.reseller_id IS NULL AND p\.name='FAZ Main \(Direct\)'\)/);
  const fs = require("node:fs");
  const path = require("node:path");
  const resellerSource = fs.readFileSync(path.join(__dirname, "..", "controllers", "resellerController.js"), "utf8");
  assert.match(resellerSource, /UPDATE pops SET reseller_id=NULL,status='inactive'/, "reseller delete must deactivate unassigned POPs");
  const initSource = fs.readFileSync(path.join(__dirname, "..", "db", "init.js"), "utf8");
  assert.match(initSource, /UPDATE pops SET status='inactive'[\s\S]*?reseller_id IS NULL AND name <> 'FAZ Main \(Direct\)'/, "boot cleanup must deactivate existing orphan POPs");
  let seenSql = null;
  let seenParams = null;
  const pops = await fetchUsagePops(async (sql, params) => {
    seenSql = sql;
    seenParams = params;
    // What PostgreSQL returns once status='active' is enforced: the deleted
    // POP is gone entirely and the inactive one is filtered out.
    return { rows: [{ id: 1, name: "FAZ Main (Direct)" }, { id: 4, name: "Bazar POP" }] };
  }, 9);
  assert.equal(seenSql, USAGE_POPS_SQL);
  assert.deepEqual(seenParams, [9]);
  assert.deepEqual(pops, [{ id: 1, name: "FAZ Main (Direct)" }, { id: 4, name: "Bazar POP" }]);
});

test("live MikroTik PPPoE sessions mark matching users Online", async () => {
  const rows = [
    { username: "rahim1", is_online: false },
    { username: "karim2", is_online: true }
  ];
  const source = await enrichUsageOnline([rows], "pppoe", {
    mikrotikService: {
      getAllActiveSessionsWithStatus: async () => ({
        liveSync: "ok",
        sessions: [{ username: "Rahim1", address: "10.10.0.5" }]
      })
    }
  });
  assert.equal(source, "mikrotik-live");
  assert.equal(rows[0].is_online, true, "connected PPPoE user must show Online");
  assert.equal(rows[1].is_online, false, "user absent from live sessions must show Offline");
});

test("live MikroTik Hotspot sessions mark matching vouchers Online by username and MAC", async () => {
  const rows = [
    { username: "AB12CD", mac_address: "", account_status: "active", expires_at: null, is_online: false },
    { username: "EF34GH", mac_address: "AA:BB:CC:DD:EE:FF", account_status: "active", expires_at: null, is_online: false },
    { username: "OLD99", mac_address: "", account_status: "expired", expires_at: "2020-01-01T00:00:00Z", is_online: false },
    { username: "OFFLINE1", mac_address: "", account_status: "active", expires_at: null, is_online: false }
  ];
  const source = await enrichUsageOnline([rows], "hotspot", {
    mikrotikService: {
      getActiveHotspotSessions: async () => [
        { user: "ab12cd", address: "10.20.0.7" },
        { user: "someone-else", address: "10.20.0.8", macAddress: "AA-BB-CC-DD-EE-FF" },
        { user: "OLD99", address: "10.20.0.9" }
      ]
    }
  });
  assert.equal(source, "mikrotik-live");
  assert.equal(rows[0].is_online, true);
  assert.equal(rows[1].is_online, true, "MAC match must mark the voucher Online");
  assert.equal(rows[2].is_online, false, "expired voucher never shows Online");
  assert.equal(rows[3].is_online, false);
});

test("unreachable router keeps the stored-session fallback instead of forcing Offline", async () => {
  const pppoeRows = [{ username: "rahim1", is_online: true }];
  const partial = await enrichUsageOnline([pppoeRows], "pppoe", {
    mikrotikService: {
      getAllActiveSessionsWithStatus: async () => ({ liveSync: "unavailable", sessions: [] })
    }
  });
  assert.equal(partial, "fallback");
  assert.equal(pppoeRows[0].is_online, true, "pppoe_live_sessions fallback must be preserved");

  const hotspotRows = [{ username: "AB12CD", is_online: true }];
  const failed = await enrichUsageOnline([hotspotRows], "hotspot", {
    mikrotikService: {
      getActiveHotspotSessions: async () => { throw new Error("router unreachable"); }
    }
  });
  assert.equal(failed, "fallback");
  assert.equal(hotspotRows[0].is_online, true, "hotspot_usage_counters fallback must be preserved");

  assert.equal(applyLiveOnlineStatus([[{ username: "x", is_online: true }]], [], "pppoe", { liveOk: false }), "fallback");
});

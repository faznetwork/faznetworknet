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
  assert.deepEqual(params.slice(5), [50, 0]);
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

  const admin = fs.readFileSync(path.join(root, "views", "admin.ejs"), "utf8");
  // Top item under Report in the sidebar.
  const reportMenu = admin.indexOf('data-key="report"');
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

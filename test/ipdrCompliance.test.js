"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeMac,
  syncSessionSnapshot,
  buildSearchWhere,
  buildIpdrCsv,
  buildBtrcSummaryCsv,
  cleanupExpiredIpdrLogs
} = require("../services/ipdrService");

test("normalizeMac formats valid MACs consistently and rejects invalid input", () => {
  assert.equal(normalizeMac("aa-bb-cc-dd-ee-ff"), "AA:BB:CC:DD:EE:FF");
  assert.equal(normalizeMac("aabbccddeeff"), "AA:BB:CC:DD:EE:FF");
  assert.equal(normalizeMac("not-a-mac"), null);
  assert.equal(normalizeMac(""), null);
});

test("IPDR session lifecycle: open, update, IP-change split, and close on disconnect", async () => {
  const rows = [];
  let nextId = 1;
  const query = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes("FROM ipdr_session_logs") && s.includes("status = 'active'")) {
      return { rows: rows.filter((r) => r.service_type === params[0] && r.status === "active").map((r) => ({ ...r })) };
    }
    if (s.includes("INSERT INTO ipdr_session_logs")) {
      rows.push({
        id: nextId++,
        service_type: params[0],
        username: params[1],
        customer_id: params[2],
        router_device_id: params[3],
        nas_ip: params[4],
        framed_ip: params[5],
        calling_station_id: params[6],
        router_session_id: params[7],
        started_at: params[8],
        last_seen_at: params[8],
        ended_at: null,
        status: "active",
        rx_bytes: params[9],
        tx_bytes: params[10],
        total_bytes: params[11]
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("SET last_seen_at")) {
      const target = rows.find((r) => r.id === params[8]);
      if (target) {
        target.last_seen_at = params[0];
        target.rx_bytes = Math.max(target.rx_bytes, params[1]);
        target.tx_bytes = Math.max(target.tx_bytes, params[2]);
        target.total_bytes = Math.max(target.total_bytes, params[3]);
      }
      return { rows: [], rowCount: 1 };
    }
    if (s.includes("SET status = 'closed'")) {
      const target = rows.find((r) => r.id === params[1] && r.status === "active");
      if (target) {
        target.status = "closed";
        target.ended_at = params[0];
      }
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  const t1 = new Date("2026-12-10T10:00:00Z");
  const r1 = await syncSessionSnapshot({
    serviceType: "pppoe",
    now: t1,
    query,
    sessions: [{ username: "10001", customerId: 5, framedIp: "10.10.0.10", callingStationId: "aa-bb-cc-11-22-33", rxBytes: 1000, txBytes: 500 }]
  });
  assert.deepEqual(r1, { serviceType: "pppoe", opened: 1, updated: 0, closed: 0 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].calling_station_id, "AA:BB:CC:11:22:33");

  // Same IP/MAC -> updates existing open row
  const t2 = new Date("2026-12-10T10:05:00Z");
  const r2 = await syncSessionSnapshot({
    serviceType: "pppoe",
    now: t2,
    query,
    sessions: [{ username: "10001", customerId: 5, framedIp: "10.10.0.10", callingStationId: "AA:BB:CC:11:22:33", rxBytes: 5000, txBytes: 2000 }]
  });
  assert.deepEqual(r2, { serviceType: "pppoe", opened: 0, updated: 1, closed: 0 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rx_bytes, 5000);
  assert.equal(rows[0].total_bytes, 7000);

  // IP changed -> closes old row and opens a new row
  const t3 = new Date("2026-12-10T10:10:00Z");
  const r3 = await syncSessionSnapshot({
    serviceType: "pppoe",
    now: t3,
    query,
    sessions: [{ username: "10001", customerId: 5, framedIp: "10.10.0.99", callingStationId: "AA:BB:CC:11:22:33", rxBytes: 200, txBytes: 100 }]
  });
  assert.deepEqual(r3, { serviceType: "pppoe", opened: 1, updated: 0, closed: 1 });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].status, "closed");
  assert.equal(rows[0].ended_at, t3);
  assert.equal(rows[1].status, "active");
  assert.equal(rows[1].framed_ip, "10.10.0.99");

  // Absent from full snapshot -> closes remaining active row
  const t4 = new Date("2026-12-10T10:15:00Z");
  const r4 = await syncSessionSnapshot({ serviceType: "pppoe", now: t4, query, sessions: [] });
  assert.deepEqual(r4, { serviceType: "pppoe", opened: 0, updated: 0, closed: 1 });
  assert.equal(rows[1].status, "closed");
  assert.equal(rows[1].ended_at, t4);
});

test("buildSearchWhere handles IP, MAC, username, serviceType, status, and date range", () => {
  const { whereSql, params } = buildSearchWhere({
    serviceType: "pppoe",
    status: "closed",
    username: "Rahim",
    ip: "103.54.37.",
    mac: "aa-bb-cc-dd-ee-ff",
    from: "2026-12-01",
    to: "2026-12-10"
  });
  assert.match(whereSql, /l\.service_type = \$1/);
  assert.match(whereSql, /l\.status = \$2/);
  assert.match(whereSql, /LOWER\(l\.username\) LIKE \$3/);
  assert.match(whereSql, /l\.framed_ip ILIKE \$4/);
  assert.match(whereSql, /l\.calling_station_id = \$5/);
  assert.match(whereSql, /l\.started_at >= \(\$6::date::timestamp AT TIME ZONE 'Asia\/Dhaka'\)/);
  assert.match(whereSql, /l\.started_at < \(\(\$7::date \+ INTERVAL '1 day'\)::timestamp AT TIME ZONE 'Asia\/Dhaka'\)/);
  assert.deepEqual(params, ["pppoe", "closed", "%rahim%", "103.54.37.%", "AA:BB:CC:DD:EE:FF", "2026-12-01", "2026-12-10"]);
});

test("buildIpdrCsv and buildBtrcSummaryCsv include dynamic metadata and neutralize formula injection", () => {
  const ipdrCsv = buildIpdrCsv(
    [{
      id: 42,
      service_type: "pppoe",
      username: "10001",
      customer_name: "=CMD()",
      customer_phone: "01711000001",
      package_name: "10 Mbps",
      framed_ip: "10.0.0.5",
      calling_station_id: "AA:BB:CC:DD:EE:FF",
      nas_ip: "103.54.37.182",
      status: "closed",
      started_at: "2026-12-10T08:00:00Z",
      last_seen_at: "2026-12-10T09:00:00Z",
      ended_at: "2026-12-10T09:00:00Z",
      rx_bytes: 1048576,
      tx_bytes: 524288,
      total_bytes: 1572864
    }],
    { companyName: "FAZ NETWORK", btrcLicense: "BTRC-ISP-999" }
  );
  assert.match(ipdrCsv, /FAZ NETWORK/);
  assert.match(ipdrCsv, /BTRC-ISP-999/);
  assert.match(ipdrCsv, /'=CMD\(\)/);
  assert.match(ipdrCsv, /AA:BB:CC:DD:EE:FF/);

  const btrcCsv = buildBtrcSummaryCsv(
    {
      byService: [{ service_type: "PPPoE", total: 100, active: 90, expired: 10, other: 0 }],
      byPackage: [{ package_name: "10 Mbps", rate_limit: "10M/10M", price: 500, total: 60, active: 55, expired: 5 }],
      byArea: [{ area_zone: "Atwari", total: 100, active: 90, expired: 10 }]
    },
    { companyName: "FAZ NETWORK", btrcLicense: "BTRC-ISP-999" }
  );
  assert.match(btrcCsv, /BTRC Subscriber Compliance Summary/);
  assert.match(btrcCsv, /10 Mbps,10M\/10M,500,60,55,5/);
  assert.match(btrcCsv, /Atwari,100,90,10/);
});

test("cleanupExpiredIpdrLogs deletes closed rows older than retentionDays", async () => {
  const calls = [];
  const res = await cleanupExpiredIpdrLogs({
    retentionDays: 180,
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rowCount: calls.length === 1 ? 3 : 0, rows: [] };
    }
  });
  assert.equal(res.retentionDays, 180);
  assert.equal(res.deleted, 3);
  assert.match(calls[0].sql, /status = 'closed'/);
  assert.equal(calls[0].params[0], 180);
});

// P1-14: the cleanup DELETE must be tenant-scoped for tenant 2 through the
// real SQL rewriter (no WITH ... DELETE ... USING shape, which PostgreSQL
// rejects once rewritten), so one tenant's retention policy never deletes
// another tenant's BTRC logs.
test("cleanupExpiredIpdrLogs DELETE is scoper-safe and tenant-scoped for tenant 2", async () => {
  const { scopeSqlForTenant } = require("../services/tenantSqlScope");
  const calls = [];
  await cleanupExpiredIpdrLogs({
    retentionDays: 90,
    query: async (sql) => {
      calls.push(sql);
      return { rowCount: 0, rows: [] };
    }
  });
  assert.ok(calls.length > 0, "cleanup must issue a DELETE");
  const scoped = scopeSqlForTenant(calls[0], 2);
  assert.ok(!scoped.includes("DELETE FROM (SELECT"), "rewritten DELETE must not target a subquery");
  const hits = (scoped.match(/tenant_id = 2/g) || []).length;
  assert.ok(hits >= 2, "outer DELETE and inner SELECT must both carry the tenant filter, got " + hits);
});

test("IPDR cleanup runs per tenant from the notification-history job", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const job = fs.readFileSync(path.join(__dirname, "..", "jobs", "notificationHistoryCleanup.js"), "utf8");
  assert.ok(job.includes("forEachActiveTenant"), "IPDR cleanup must iterate active tenants");
  assert.ok(job.includes("cleanupExpiredIpdrLogs"), "job must still run the IPDR cleanup");
});

test("views/admin.ejs registers /admin/reports/ipdr across cleanRoute, routeFromPath, routeUrl, and dispatchRoute", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const adminSrc = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.match(adminSrc, /if\s*\(\s*route\.view\s*===\s*'ipdr-reports'\s*\)\s*return\s*\{\s*view:\s*'ipdr-reports'\s*\}/);
  assert.match(adminSrc, /'\/admin\/reports\/ipdr':\s*\{\s*view:\s*'ipdr-reports'\s*\}/);
  assert.match(adminSrc, /if\s*\(\s*normalized\.view\s*===\s*'ipdr-reports'\s*\)\s*return\s*'\/admin\/reports\/ipdr'/);
  assert.match(adminSrc, /case\s*'ipdr-reports':\s*return\s*callIfAvailable\('loadIpdrReportsModule'\)/);
  assert.match(adminSrc, /window\.loadIpdrReportsModule\s*=/);
});

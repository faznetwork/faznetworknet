"use strict";
// Hotspot Vouchers & Sales Hub consolidation + bulk unused-voucher delete.
// Covers the bulk-delete endpoint (auth shape, tenant isolation, batch
// summary with partial failure, soft-delete financial invariant) and the
// unified view/route parity (single sidebar item, deep links preserved,
// hub tabs, bulk selection UI, accurate delete copy, no Kick button).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const adminEjs = (fs.readFileSync(path.join(ROOT, "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
const hotspotRoutesSrc = fs.readFileSync(path.join(ROOT, "routes", "hotspotRoutes.js"), "utf8");
const serverSrc = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
const userControllerSrc = fs.readFileSync(path.join(ROOT, "controllers", "hotspotUserController.js"), "utf8");
const deletionServiceSrc = fs.readFileSync(path.join(ROOT, "services", "hotspotDeletionService.js"), "utf8");
const enLocale = JSON.parse(fs.readFileSync(path.join(ROOT, "public", "locales", "en.json"), "utf8"));
const bnLocale = JSON.parse(fs.readFileSync(path.join(ROOT, "public", "locales", "bn.json"), "utf8"));

const userController = require("../controllers/hotspotUserController");
const deletionService = require("../services/hotspotDeletionService");
const tenantContext = require("../services/tenantContext");
const { scopeSqlForTenant } = require("../services/tenantSqlScope");

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  return res;
}

async function callBulkDelete(t, usernames, tenantId = 1) {
  t.mock.method(tenantContext, "getCurrentTenantId", () => tenantId);
  const req = { body: { usernames } };
  const res = mockRes();
  await userController.bulkDelete(req, res);
  return res;
}

// ---------------------------------------------------------------- bulk delete

test("bulk delete rejects an empty or non-array usernames payload with 400", async (t) => {
  t.mock.method(deletionService, "deleteHotspotSubscriber", async () => ({}));
  for (const bad of [[], "user1", null, undefined, []]) {
    const res = await callBulkDelete(t, bad);
    assert.equal(res.statusCode, 400, "expected 400 for " + JSON.stringify(bad));
    assert.equal(res.body.success, false);
  }
});

test("bulk delete rejects more than 100 usernames per batch with 400", async (t) => {
  t.mock.method(deletionService, "deleteHotspotSubscriber", async () => ({}));
  const tooMany = Array.from({ length: 101 }, (_, i) => "user" + i);
  const res = await callBulkDelete(t, tooMany);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /at most 100/);
});

test("bulk delete deduplicates usernames and deletes each once", async (t) => {
  const called = [];
  t.mock.method(deletionService, "deleteHotspotSubscriber", async ({ identifier }) => {
    called.push(identifier);
    return { username: identifier };
  });
  const res = await callBulkDelete(t, ["alpha", "beta", "alpha", "  beta  "]);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(res.body.deleted, ["alpha", "beta"]);
  assert.deepEqual(res.body.failed, []);
  assert.deepEqual(called, ["alpha", "beta"]);
  assert.equal(res.body.requested, 2);
  assert.equal(res.body.deletedCount, 2);
  assert.equal(res.body.failedCount, 0);
});

test("bulk delete returns a partial-failure summary and never aborts the batch", async (t) => {
  const called = [];
  t.mock.method(deletionService, "deleteHotspotSubscriber", async ({ identifier }) => {
    called.push(identifier);
    if (identifier === "bad-one") {
      const err = new Error("RouterOS purge not verified");
      err.code = "HOTSPOT_PURGE_NOT_VERIFIED";
      err.statusCode = 502;
      throw err;
    }
    return { username: identifier };
  });
  const res = await callBulkDelete(t, ["good-one", "bad-one", "good-two"]);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(res.body.deleted, ["good-one", "good-two"]);
  assert.equal(res.body.failed.length, 1);
  assert.equal(res.body.failed[0].username, "bad-one");
  assert.match(res.body.failed[0].reason, /purge not verified/i);
  assert.deepEqual(called, ["good-one", "bad-one", "good-two"]);
  assert.match(res.body.message, /2 voucher\(s\) deleted, 1 failed/);
});

test("bulk delete reports the current tenant id", async (t) => {
  t.mock.method(deletionService, "deleteHotspotSubscriber", async () => ({}));
  const res = await callBulkDelete(t, ["tenant-user"], 7);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.tenantId, 7);
});

test("bulk delete never hard-deletes vouchers or financial rows (soft-delete invariant)", () => {
  for (const sql of ["DELETE FROM hotspot_vouchers", "DELETE FROM hotspot_voucher_payments", "DELETE FROM transactions"]) {
    assert.equal(userControllerSrc.toLowerCase().includes(sql.toLowerCase()), false,
      "bulk delete must not run " + sql);
    assert.equal(deletionServiceSrc.toLowerCase().includes(sql.toLowerCase()), false,
      "deletion service must not run " + sql);
  }
  assert.match(userControllerSrc, /deleteHotspotSubscriber/);
  assert.match(deletionServiceSrc, /SET status='deleted'/);
});

test("tenant scoping restricts the deletion lookup and soft-delete update to one tenant", () => {
  const lookup = "SELECT id,username,mac_address,last_known_mac,status FROM hotspot_vouchers " +
    "WHERE ($1::bigint IS NOT NULL AND id=$1) OR LOWER(username)=LOWER($2) " +
    "OR LOWER(COALESCE(mac_address,''))=LOWER($2) OR LOWER(COALESCE(last_known_mac,''))=LOWER($2) " +
    "ORDER BY CASE WHEN ($1::bigint IS NOT NULL AND id=$1) THEN 0 ELSE 1 END,id DESC LIMIT 1";
  const scopedLookup = scopeSqlForTenant(lookup, 2);
  assert.match(scopedLookup, /tenant_id = 2/);
  const update = "UPDATE hotspot_vouchers AS v SET status='deleted', mac_address=NULL WHERE v.id=$1 RETURNING v.id";
  const scopedUpdate = scopeSqlForTenant(update, 2);
  assert.match(scopedUpdate, /v\.tenant_id = 2/);
  assert.match(userControllerSrc, /getCurrentTenantId\(\)/);
});

test("bulk delete route is mounted under /api/hotspot for admin roles", () => {
  assert.match(hotspotRoutesSrc, /router\.post\("\/vouchers\/bulk-delete",\s*userController\.bulkDelete\)/);
  assert.match(serverSrc, /app\.use\("\/api\/hotspot",\s*requireRole\(\["super_admin","tenant_admin","admin","staff"\]\),\s*requireStaffReadOnly,\s*hotspotRoutes\)/);
});

// ------------------------------------------------------------- hub / route parity

test("sidebar has clean 8-item Hotspot menu with Generate & Print and Vouchers & Cleanup; sales redirects to Accounts Revenue", () => {
  const sbStart = adminEjs.indexOf('id="sidebar"');
  const sbEnd = adminEjs.indexOf("</nav>", sbStart);
  const sidebar = adminEjs.slice(sbStart, sbEnd);
  assert.match(sidebar, /data-key="hotspot_generate_print">Generate &amp; Print</);
  assert.match(sidebar, /data-key="vouchers_cleanup">Vouchers &amp; Cleanup</);
  assert.equal(sidebar.includes('href="/admin/hotspot/vouchers/manage"'), true,
    "Vouchers & Cleanup is a clean Hotspot sidebar item");
  assert.equal(sidebar.includes('href="/admin/hotspot/sales"'), false,
    "Hotspot sales is consolidated under Accounts & Expenses -> Income / Revenue");
  assert.equal(sidebar.includes('href="/admin/reports/hotspot-revenue"'), false,
    "Hotspot revenue is consolidated under Accounts & Expenses -> Income / Revenue");
  assert.equal(sidebar.includes('href="/admin/hotspot/add-user"'), false,
    "add user is a button, not a sidebar item");
  const links = [...new Set([...sidebar.matchAll(/href="(\/admin[^"#?]*)"/g)].map((m) => m[1]))];
  assert.ok(links.length >= 50, "expected at least 50 sidebar admin links, found " + links.length);
  // Deep links keep working: routeFromPath still maps cleanup and sales.
  assert.match(adminEjs, /'\/admin\/hotspot\/vouchers\/cleanup':\s*\{\s*view: 'hotspot', section: 'vouchers', filter: 'cleanup'\s*\}/);
  assert.match(adminEjs, /'\/admin\/hotspot\/sales':\s*\{\s*view: 'hotspot', section: 'sales'\s*\}/);
  assert.match(adminEjs, /if \(r\.section === 'vouchers'\) return callIfAvailable\('loadHotspotVoucherRecords'/);
  assert.match(adminEjs, /if \(r\.section === 'sales'\) return callIfAvailable\('loadHotspotVoucherSales'\)/);
});

test("hub tabs cover All Vouchers, Unused, Expired & Cleanup and Sales History", () => {
  for (const filter of ["all", "unused", "cleanup", "sales"]) {
    assert.ok(adminEjs.includes('data-hub-filter="' + filter + '"'), "missing hub tab " + filter);
  }
  assert.match(adminEjs, /data-hub-filter="all"[^>]*>All Vouchers</);
  assert.match(adminEjs, /data-hub-filter="unused"[^>]*>Unused</);
  assert.match(adminEjs, /data-hub-filter="cleanup"[^>]*>Expired &amp; Cleanup</);
  assert.match(adminEjs, /data-hub-filter="sales"[^>]*>Sales History</);
  assert.ok(adminEjs.includes("window.markHotspotHubTab"), "active-tab helper must exist");
});

test("bulk selection UI exists: select-all, per-row checkboxes, bulk bar, bulk-delete call", () => {
  assert.ok(adminEjs.includes('id="hotspotSelectAll"'), "select-all checkbox");
  assert.ok(adminEjs.includes('class="form-check-input hotspot-voucher-select"'), "per-row checkbox");
  assert.ok(adminEjs.includes('id="hsBulkBar"'), "bulk action bar");
  assert.ok(adminEjs.includes('id="hsBulkDeleteBtn"'), "Delete Selected button");
  assert.ok(adminEjs.includes('id="hsBulkClearBtn"'), "Clear button");
  assert.ok(adminEjs.includes('id="hsBulkCount"'), "selected count");
  assert.ok(adminEjs.includes("window.deleteSelectedHotspotVouchers"), "bulk delete handler");
  assert.ok(adminEjs.includes("window.clearHotspotVoucherSelection"), "clear handler");
  assert.ok(adminEjs.includes("window.toggleHotspotSelectAll"), "select-all handler");
  assert.ok(adminEjs.includes("window.toggleHotspotVoucherSelection"), "row toggle handler");
  assert.ok(adminEjs.includes("'/api/hotspot/vouchers/bulk-delete'"), "bulk-delete API call");
  assert.ok(adminEjs.includes("spinner-border"), "loading spinner during bulk delete");
});

test("delete copy is accurate and the broken Kick button is gone", () => {
  assert.equal(adminEjs.includes("Archive this voucher in the panel database only? The MikroTik user and sessions will remain untouched."), false,
    "stale delete confirmation must be gone");
  assert.ok(adminEjs.includes("The hotspot user and its sessions will be removed from MikroTik, and the voucher will be marked deleted in the panel."),
    "accurate delete confirmation");
  assert.ok(adminEjs.includes("Voucher sales, payment and transaction history are preserved."),
    "financial-history note in delete confirmation");
  assert.equal(adminEjs.includes("kickHotspotVoucher"), false,
    "broken Kick button (always 409) must be gone from the voucher UI");
});

test("voucher records, sales and stats APIs stay routed", () => {
  assert.match(hotspotRoutesSrc, /router\.get\("\/voucher-records"/);
  assert.match(hotspotRoutesSrc, /router\.get\("\/voucher-sales"/);
  assert.match(hotspotRoutesSrc, /router\.get\("\/voucher-stats"/);
});

test("new hub and bulk labels exist in both locales with parity", () => {
  const keys = [
    "vouchers_cleanup",
    "hotspot_hub_all_vouchers",
    "hotspot_hub_unused",
    "hotspot_hub_sales_history",
    "hotspot_bulk_delete_selected",
    "hotspot_bulk_clear",
    "hotspot_bulk_selected",
  ];
  for (const key of keys) {
    assert.ok(typeof enLocale[key] === "string" && enLocale[key].length > 0, "missing en key " + key);
    assert.ok(typeof bnLocale[key] === "string" && bnLocale[key].length > 0, "missing bn key " + key);
  }
  assert.equal(enLocale.vouchers_cleanup, "Vouchers & Cleanup");
  assert.equal(bnLocale.vouchers_cleanup, "ভাউচার ও ক্লিনআপ");
});

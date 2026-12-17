"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const churn = require("../services/churnService");
const broadcast = require("../controllers/broadcastController");
const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");

test("left transition requires a valid reason only when newly leaving", () => {
  assert.match(churn.validateLeftTransition("active", "left", ""), /Select a reason/);
  assert.match(churn.validateLeftTransition("active", "left", "bogus"), /Select a reason/);
  assert.equal(churn.validateLeftTransition("active", "left", "price"), null);
  assert.equal(churn.validateLeftTransition("left", "left", ""), null);
  assert.equal(churn.validateLeftTransition("left", "active", ""), null);
  assert.equal(churn.normalizeLeftReason(" Competitor "), "competitor");
  assert.equal(churn.normalizeLeftReason("nope"), "");
});

test("history recorder skips unchanged status and inserts tenant-scoped row", async () => {
  const calls = [];
  const q = async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; };
  assert.equal((await churn.recordStatusHistory(q, { tenantId: 2, customerId: 5, oldStatus: "active", newStatus: "active" })).recorded, false);
  assert.equal(calls.length, 0);
  assert.equal((await churn.recordStatusHistory(q, {
    tenantId: 2, customerId: 5, username: "u1", oldStatus: "active", newStatus: "left", reason: "moved", changedBy: "admin"
  })).recorded, true);
  assert.match(calls[0].sql, /INSERT INTO customer_status_history/);
  assert.deepEqual(calls[0].params.slice(0, 5), [2, 5, "u1", "active", "left"]);
  // Safe wrapper never throws (billing must not break on history failure).
  assert.equal((await churn.recordStatusHistorySafe(async () => { throw new Error("db down"); },
    { tenantId: 1, oldStatus: "active", newStatus: "expired" })).recorded, false);
});

test("daily snapshot aggregates by status/package/pop/reseller, tenant-scoped, upsert", async () => {
  const calls = [];
  const q = async (sql, params) => { calls.push({ sql, params }); return { rowCount: 3 }; };
  const out = await churn.snapshotForTenant(q, 7, "2026-12-13");
  assert.equal(out.rows, 3);
  assert.match(calls[0].sql, /INSERT INTO customer_status_daily/);
  assert.match(calls[0].sql, /GROUP BY c.tenant_id/);
  assert.match(calls[0].sql, /ON CONFLICT \(tenant_id, snapshot_date, status/);
  assert.deepEqual(calls[0].params, [7, "2026-12-13"]);
  assert.match(churn.dhakaDate(new Date("2026-12-13T20:00:00Z")), /^2026-12-14$/);
});

test("at-risk scoring is explainable", () => {
  const hot = churn.scoreAtRisk({ status: "expired", days_overdue: 40, usage_recent_bytes: 10, usage_prior_bytes: 100, open_tickets_30d: 2 });
  assert.equal(hot.score, 100);
  assert.ok(hot.reasons.some((r) => /overdue/.test(r)));
  assert.ok(hot.reasons.some((r) => /usage drop/.test(r)));
  assert.ok(hot.reasons.some((r) => /ticket/.test(r)));
  const calm = churn.scoreAtRisk({ status: "active", days_overdue: 0, usage_recent_bytes: 100, usage_prior_bytes: 100, open_tickets_30d: 0 });
  assert.equal(calm.score, 0);
});

test("growth/churn math: churn %, net adds, LTV, win-back", async () => {
  const q = async (sql) => {
    if (/WITH months/.test(sql)) return { rows: [{ month: "2026-12", new_customers: 10, left_customers: 4, active_at_start: 100 }] };
    if (/COALESCE\(pop\.name/.test(sql)) return { rows: [{ label: "POP A", left_count: 3 }] };
    if (/COALESCE\(c\.package_name/.test(sql)) return { rows: [{ label: "Home 500", left_count: 4 }] };
    if (/COALESCE\(r\.name/.test(sql)) return { rows: [{ label: "Reseller A", left_count: 2 }] };
    if (/COALESCE\(reason/.test(sql)) return { rows: [{ label: "price", left_count: 4 }] };
    if (/cohort_month/.test(sql)) return { rows: [{ cohort_month: "2026-10", joined: 20, retained: 15, still_active: 12 }] };
    if (/AS arpu/.test(sql)) return { rows: [{ arpu: 500, active_customers: 100, avg_lifetime_months: 10, left_customers: 4 }] };
    if (/customer_usage_daily/.test(sql)) return { rows: [{ id: 1, username: "u1", full_name: "U One", phone: "01700000000", package_name: "Home 500", status: "expired", days_overdue: 20, usage_recent_bytes: 10, usage_prior_bytes: 100, open_tickets_30d: 1 }] };
    if (/broadcast_recipients/.test(sql)) return { rows: [{ messaged: 8, reactivated: 3 }] };
    if (/total_customers/.test(sql)) return { rows: [{ active_customers: 100, total_customers: 120 }] };
    throw new Error("unexpected SQL: " + sql.slice(0, 80));
  };
  const d = await churn.getGrowthChurn(q, 1, { months: 1 });
  const cur = d.currentMonth;
  assert.equal(cur.newCustomers, 10);
  assert.equal(cur.leftCustomers, 4);
  assert.equal(cur.netAdds, 6);
  assert.equal(cur.churnPercent, 4);
  assert.equal(cur.denominatorSource, "snapshot");
  assert.equal(d.ltv.estimatedLtv, 5000);
  assert.equal(d.cohort[0].retentionPercent, 75);
  assert.equal(d.winback90d.reactivated, 3);
  assert.equal(d.atRisk[0].username, "u1");
  assert.ok(d.atRisk[0].score > 0);
});

test("broadcast left audience: filters, cooldown, customer_id preserved", async () => {
  const calls = [];
  const q = async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [{ customer_id: 42, user_type: "pppoe", name: "Left User", username: "left1", package: "Home 500", phone: "01712345678", expiry_date: "2026-11-01", amount: 500 }] };
  };
  const rows = await broadcast.queryAudience("left_60", { popId: 3, package: "Home 500", cooldownDays: 14, tenantId: 1 }, q);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].customer_id, 42);
  assert.match(calls[0].sql, /status,''\)\)='left'/);
  assert.match(calls[0].sql, /left_at>=NOW\(\)/);
  assert.match(calls[0].sql, /pop_id=\$/);
  assert.match(calls[0].sql, /NOT EXISTS \(SELECT 1 FROM broadcast_recipients/);
  assert.deepEqual(calls[0].params, [60, 1, 3, "Home 500", 14]);
  assert.equal(broadcast.normalizeAudience("left_30"), "left_30");
  assert.throws(() => broadcast.normalizeAudience("bogus"), /supported audience/);
  assert.equal(broadcast.normalizeLeftFilters({}).cooldownDays, 14);
});

test("schema, init, tenant scope, job lock and writers are wired", () => {
  const schema = read("db/schema.sql"), init = read("db/init.js");
  for (const needle of ["left_at", "left_reason", "customer_status_history", "customer_status_daily", "reactivated_at"]) {
    assert.ok(schema.includes(needle), "schema " + needle);
    assert.ok(init.includes(needle), "init " + needle);
  }
  assert.ok(init.includes("syncChurnTables"));
  const scope = read("services/tenantSqlScope.js");
  assert.ok(scope.includes('"customer_status_history"') && scope.includes('"customer_status_daily"'));
  const job = read("jobs/customerStatusSnapshot.js");
  assert.ok(job.includes("20261219") && job.includes("forEachActiveTenant"));
  assert.ok(read("server.js").includes("customerStatusSnapshot"));
  assert.ok(read("server.js").includes("/admin/reports/growth-churn"));
  const cust = read("controllers/customerController.js");
  assert.ok(cust.includes("LEFT_REASON_REQUIRED") && cust.includes('newStatus:"deleted"'));
  assert.ok(read("jobs/billingCron.js").includes("billing_expiry"));
  assert.ok(read("routes/reportRoutes.js").includes("/growth-churn"));
});

test("UI: left option + reason, broadcast win-back options, report page, cache bump", () => {
  const admin = read("views/admin.ejs");
  assert.ok(admin.includes('value="left"') && admin.includes('id="cpLeftReason"'));
  assert.ok(admin.includes('value="left_30"') && admin.includes('id="broadcastCooldown"'));
  assert.ok(admin.includes("/admin/reports/growth-churn"));
  assert.ok(admin.includes("admin-app.js?v=static-ip-pool-modal-20261218"));
  const reports = read("views/reports.ejs");
  assert.ok(reports.includes("growth-churn") && reports.includes("churn-report.js?v=area4-churn-20261213"));
  const app = read("public/js/admin-app.js");
  assert.ok(app.includes("leftReason") && app.includes("Select a reason for leaving"));
});

test("en/bn locale parity for churn keys", () => {
  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  assert.equal(Object.keys(en).length, Object.keys(bn).length);
  for (const k of ["growth_churn_report", "churn_at_risk", "left_reason_price", "broadcast_left_90", "customer_left_reason_required"]) {
    assert.ok(en[k] && bn[k], k);
  }
});

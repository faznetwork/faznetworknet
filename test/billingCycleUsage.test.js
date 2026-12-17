"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const svc = require("../services/customerUsageService");
const reports = require("../controllers/reportController");

test("cycle_start: actual recharge date wins inside the derived window", () => {
  // Monthly, expiry 2027-01-10 -> derived start 2026-12-10. Paid late on
  // 2026-12-12 (expiry manually set): actual start is the payment date.
  const r = svc.resolveCycleStart({
    expiryDate: "2027-01-10", cycle: "monthly",
    lastPaymentDate: "2026-12-12", today: "2026-12-14",
  });
  assert.equal(r.startDate, "2026-12-12");
  assert.equal(r.source, "payment");
  assert.equal(r.derivedStartDate, "2026-12-10");
  // Early renewal a few days before the derived start still counts.
  const early = svc.resolveCycleStart({
    expiryDate: "2027-01-10", cycle: "monthly",
    lastPaymentDate: "2026-12-05", today: "2026-12-14",
  });
  assert.equal(early.startDate, "2026-12-05");
  assert.equal(early.source, "payment");
});

test("cycle_start: stacked/old payment and missing payment fall back to derived", () => {
  // Paid two cycles at once long before the current window: derived wins,
  // past cycles are not double-counted.
  const stacked = svc.resolveCycleStart({
    expiryDate: "2027-01-10", cycle: "monthly",
    lastPaymentDate: "2026-11-10", today: "2026-12-14",
  });
  assert.equal(stacked.startDate, "2026-12-10");
  assert.equal(stacked.source, "derived");
  const none = svc.resolveCycleStart({
    expiryDate: "2027-01-10", cycle: "monthly", today: "2026-12-14",
  });
  assert.equal(none.startDate, "2026-12-10");
  assert.equal(none.source, "derived");
  // Future payment date is never a cycle start.
  const future = svc.resolveCycleStart({
    expiryDate: "2027-01-10", cycle: "monthly",
    lastPaymentDate: "2026-12-20", today: "2026-12-14",
  });
  assert.equal(future.source, "derived");
});

test("cycle_start: last_paid_at then activation, fixed-day cycles", () => {
  const paidAt = svc.resolveCycleStart({
    expiryDate: "2026-12-29", cycle: "15_days",
    lastPaidAt: "2026-12-14T10:00:00+06:00", today: "2026-12-14",
  });
  assert.equal(paidAt.startDate, "2026-12-14");
  assert.equal(paidAt.source, "payment");
  const activation = svc.resolveCycleStart({
    expiryDate: "2027-01-05", cycle: "monthly",
    connectionDate: "2026-12-06", today: "2026-12-14",
  });
  assert.equal(activation.startDate, "2026-12-06");
  assert.equal(activation.source, "activation");
});

test("getCustomerUsage sums from the resolved cycle_start", async () => {
  const today = svc.dhakaToday();
  const expiry = svc.shiftUsageDate(today, 20);
  const payment = svc.shiftUsageDate(today, -2);
  const rows = [
    { usage_date: svc.shiftUsageDate(today, -5), download_bytes: 1000, upload_bytes: 0 },
    { usage_date: payment, download_bytes: 100, upload_bytes: 50 },
    { usage_date: today, download_bytes: 200, upload_bytes: 50 },
  ];
  const usage = await svc.getCustomerUsage(
    async () => ({ rows }),
    { id: 7, username: "u7", expiration_date: expiry, billing_cycle: "monthly", last_payment_date: payment }
  );
  assert.equal(usage.cycle.startDate, payment);
  assert.equal(usage.cycle.startSource, "payment");
  assert.equal(usage.summary.totalBytes, "400");
  assert.equal(usage.cycles[0].startDate, payment);
  assert.equal(usage.cycles[0].totalBytes, "400");
});

test("usage analytics query: lateral cycle aggregate, tenant-isolated, same query", () => {
  const opts = reports.normalizeUsageQuery({ type: "pppoe", period: "month" }, 9);
  const { sql, params } = reports.buildUsageAnalyticsQuery(opts, { limit: 50, offset: 0 });
  assert.match(sql, /FROM transactions t\s+WHERE t\.tenant_id=\$1 AND LOWER\(t\.matched_username\)=LOWER\(c\.username\)/);
  assert.match(sql, /t\.status IN \('PAID','processed'\) AND t\.used=TRUE/);
  assert.match(sql, /COALESCE\(t\.claim_flow,''\) NOT IN \('wallet','hotspot','force_hotspot','saas'\)/);
  assert.match(sql, /FROM customer_usage_daily cu\s+WHERE cu\.tenant_id=\$1 AND cu\.customer_id=c\.id\s+AND cu\.usage_date BETWEEN cyc\.cycle_start_date AND cyc\.cycle_end_date/);
  assert.match(sql, /LEAST\(\$\d+::date, cand\.expiry_date\) AS cycle_end_date/);
  assert.match(sql, /cyc\.cycle_start_date, cyc\.cycle_end_date, cyc\.cycle_start_source/);
  assert.equal(params[0], 9);
  assert.ok(params.includes(opts.today));
  // Hotspot branch carries no billing-cycle lateral.
  const hot = reports.buildUsageAnalyticsQuery(
    reports.normalizeUsageQuery({ type: "hotspot", period: "today" }, 9), {});
  assert.doesNotMatch(hot.sql, /cycle_start_date/);
});

test("shape + CSV + summary carry cycle totals and GB", () => {
  const row = reports.shapeUsageRow({
    customer_id: 11, full_name: "Rahim", username: "rahim1",
    cycle_start_date: "2026-12-05", cycle_end_date: "2026-12-14",
    cycle_start_source: "payment",
    cycle_download_bytes: "1073741824", cycle_upload_bytes: "1073741824",
    cycle_total_bytes: "2147483648",
    download_bytes: 10, upload_bytes: 5, total_bytes: 15,
  }, "pppoe");
  assert.equal(row.cycle_start_date, "2026-12-05");
  assert.equal(row.cycle_total_gb, 2);
  assert.equal(reports.summarizeUsageRows([row]).total_cycle_bytes, 2147483648);
  const csv = reports.buildUsageCsv([row], "pppoe");
  assert.match(csv.split("\r\n")[0], /Billing Cycle Start,Billing Cycle Through/);
  assert.match(csv, /2026-12-05,2026-12-14,1073741824,1073741824,2147483648,2/);
});

test("360/self-care selects join latest payment; UI column + i18n + cache", () => {
  for (const fn of ["controllers/customerController.js", "controllers/customerSelfCareController.js"]) {
    const src = read(fn);
    assert.match(src, /pay\.last_payment_date/);
    assert.match(src, /t\.tenant_id=c\.tenant_id AND LOWER\(t\.matched_username\)=LOWER\(c\.username\)/);
  }
  const app = read("public/js/admin-app.js");
  assert.match(app, /usage_billing_cycle/);
  assert.match(app, /row\.cycle_total_bytes/);
  assert.match(app, /row\.cycle_start_date/);
  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  assert.ok(en.usage_billing_cycle && bn.usage_billing_cycle);
  assert.notEqual(en.usage_billing_cycle, bn.usage_billing_cycle);
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  assert.ok(read("views/admin.ejs").includes("admin-app.js?v=static-ip-pool-modal-20261218"));
  assert.match(read("views/customer-profile.ejs"), /cycle\.startSource==='payment'/);
});

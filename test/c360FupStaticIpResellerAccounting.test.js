"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("Part 1: Customer 360 renders balanced 2-column Static IP + Customer FUP row below KPIs and clean state-driven Static IP UX", () => {
  const view = read("views/customer-profile.ejs");
  const kpiIdx = view.indexOf("Real-time Session");
  const rowIdx = view.indexOf('id="c360NetworkControlsRow"');
  const sipIdx = view.indexOf('id="staticIpCard"');
  const fupIdx = view.indexOf('id="fup360Card"');
  const heroEndIdx = view.indexOf("</section>", view.indexOf('class="hero'));

  assert.ok(kpiIdx > heroEndIdx, "KPI row appears after hero header");
  assert.ok(rowIdx > kpiIdx, "2-column controls row sits directly below the 3 KPI cards");
  assert.ok(sipIdx > rowIdx && fupIdx > sipIdx, "Static IP card is left column, Customer FUP card is right column");
  assert.ok(view.includes('id="staticIpCol"') && view.includes('id="fup360Col"'), "responsive col-12 col-lg-6 columns exist");
  assert.ok(view.includes('id="sipInlineForm"') && view.includes('id="saveStaticIpBtn"') && view.includes('id="cancelStaticIpBtn"'), "inline Static IP Save/Cancel form exists");

  const js = read("public/js/router-remote.js");
  assert.ok(!js.includes("dock.parentNode.insertBefore(sipCard"), "Static IP card must NOT be injected into the top hero header");
  assert.ok(!js.includes("Clear (Dynamic)"), "legacy cluttered Clear (Dynamic) button must be removed");
  for (const token of ["makeStaticIpBtn", "Make Static", "customStaticIpBtn", "Custom IP", "changeStaticIpBtn", "Change IP", "removeStaticIpBtn", "Remove Static", "FazDirtySave.runAction"]) {
    assert.ok(js.includes(token), "state-driven Static IP UX must include: " + token);
  }
});

test("Part 2a: Restore Full Speed reverts secret profile, removes queue, kicks session, deletes unused FUP profile, and advances baseline", async () => {
  const customerController = require("../controllers/customerController");
  const db = require("../db");
  const mikrotik = require("../services/mikrotikService");
  const tenantContext = require("../services/tenantContext");

  const origQuery = db.query;
  const origGetRuntime = mikrotik.runtimePool.getRuntime;

  const routerEvents = [];
  const dbUpdates = [];
  const fiftyGb = 50 * 1024 * 1024 * 1024;

  db.query = async (sql, params = []) => {
    dbUpdates.push({ sql, params });
    if (sql.includes("FROM router_devices")) {
      return { rows: [{ id: 1, name: "Core", host: "127.0.0.1", port: 8728, username: "admin", password: "secret", api_type: "native_api", is_active: true, status: "active" }] };
    }
    if (sql.includes("FROM customers c LEFT JOIN LATERAL")) {
      return {
        rows: [{
          id: 42,
          tenant_id: 2,
          username: "10018",
          full_name: "Test User",
          status: "active",
          profile: "10018-FUP",
          pkg_profile_name: "10Mbps",
          package_name: "10 Mbps Home",
          expiration_date: "2099-12-31",
          billing_cycle: "monthly",
          fup_throttled: true,
          fup_active_profile: "10018-FUP",
          fup_override_mode: "custom",
          fup_custom_cap_bytes: fiftyGb,
          fup_custom_rate_limit: "2M/2M",
          fup_custom_throttle_profile: "10018-FUP",
          fup_custom_reset_mode: "cycle",
          fup_manual_forced: false,
          fup_cycle_bytes: fiftyGb
        }]
      };
    }
    if (sql.includes("FROM customer_usage_daily")) {
      return { rows: [{ total_bytes: String(fiftyGb + 1024) }] };
    }
    return { rows: [], rowCount: 1 };
  };
  mikrotik.runtimePool.getRuntime = () => ({
    async changeSecretProfile(user, profile) {
      routerEvents.push(["changeSecretProfile", user, profile]);
      return { username: user, profile };
    },
    async removeFupQueue(user) {
      routerEvents.push(["removeFupQueue", user]);
      return { username: user, removed: 1 };
    },
    async kickActiveUser(user) {
      routerEvents.push(["kickActiveUser", user]);
      return { kicked: true, count: 1 };
    },
    async removeFupProfileIfUnused(name, opts) {
      routerEvents.push(["removeFupProfileIfUnused", name, opts?.excludeProfile]);
      return { removed: true, name };
    }
  });

  try {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await tenantContext.runWithTenant({ tenantId: 2, isRoot: false }, () =>
      customerController.restoreCustomerFupSpeed({ params: { id: "42" }, tenantId: 2, session: { adminUser: "admin" } }, res)
    );

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.equal(res.body.throttled, false);
    assert.equal(res.body.profile, "10Mbps", "must restore verified full-speed package profile, not stale FUP profile");
    assert.equal(res.body.queueRemoved, 1);
    assert.deepEqual(res.body.removedFupProfiles, ["10018-FUP"]);
    assert.equal(res.body.baselineBytes, fiftyGb + 1024);

    // Exact MikroTik order: revert secret -> remove queue -> kick/reconnect -> delete unused FUP profile
    assert.deepEqual(routerEvents[0], ["changeSecretProfile", "10018", "10Mbps"]);
    assert.deepEqual(routerEvents[1], ["removeFupQueue", "10018"]);
    assert.deepEqual(routerEvents[2], ["kickActiveUser", "10018"]);
    assert.deepEqual(routerEvents[3], ["removeFupProfileIfUnused", "10018-FUP", "10Mbps"]);

    const customerUpd = dbUpdates.find((u) => u.sql.includes("fup_baseline_bytes=$4::bigint"));
    assert.ok(customerUpd, "customers UPDATE must persist fup_baseline_bytes and fup_baseline_cycle_start");
    assert.equal(customerUpd.params[3], fiftyGb + 1024);
    assert.equal(customerUpd.params[4], "10Mbps");
  } finally {
    db.query = origQuery;
    mikrotik.runtimePool.getRuntime = origGetRuntime;
  }
});

test("Part 2b: After restore, evaluator stays at full speed until customer consumes another full cap, then re-triggers FUP", async () => {
  const fupService = require("../services/fupService");
  const { getCustomerUsage } = require("../services/customerUsageService");
  const fiftyGb = 50 * 1024 * 1024 * 1024;
  const today = "2026-12-18";
  const periodStart = "2026-12-01";

  const baseRow = {
    id: 42,
    username: "10018",
    status: "active",
    profile: "10Mbps",
    pkg_profile_name: "10Mbps",
    expiration_date: "2027-01-01",
    billing_cycle: "monthly",
    fup_throttled: false,
    fup_active_profile: null,
    fup_override_mode: "custom",
    fup_custom_cap_bytes: fiftyGb,
    fup_custom_rate_limit: "2M/2M",
    fup_custom_throttle_profile: "10018-FUP",
    fup_custom_reset_mode: "monthly_1st",
    fup_cycle_start: periodStart,
    fup_baseline_bytes: fiftyGb,
    fup_baseline_cycle_start: periodStart
  };

  const routerCalls = [];
  const fakeRouter = {
    async ensureFupProfile(data) { routerCalls.push(["ensure", data.name]); return { name: data.name }; },
    async changeSecretProfile(u, p) { routerCalls.push(["swap", u, p]); },
    async kickActiveUser(u) { routerCalls.push(["kick", u]); }
  };

  // Pass 1: raw usage is 60 GB (only +10 GB since restore baseline of 50 GB) -> stays full speed!
  const pass1 = await fupService.evaluateRows([baseRow], new Map([[42, fiftyGb + 10 * 1024 ** 3]]), {
    query: async () => ({ rows: [] }),
    router: fakeRouter,
    today,
    tenantId: 2
  });
  assert.equal(pass1.throttled, 0, "must NOT re-throttle when only 10 GB used since restore");
  assert.equal(routerCalls.length, 0);

  // Customer 360 usage card reflects 10 GB / 50 GB (20%) while preserving full 60 GB billing summary
  const usage = await getCustomerUsage(
    async () => ({ rows: [{ usage_date: today, download_bytes: String(fiftyGb + 10 * 1024 ** 3), upload_bytes: "0" }] }),
    { ...baseRow, fup_baseline_cycle_start: periodStart, fup_baseline_bytes: fiftyGb, expiration_date: "2027-01-01" }
  );
  assert.equal(usage.fup.usedBytes, String(10 * 1024 ** 3));
  assert.equal(usage.fup.percentUsed, 20);
  assert.equal(usage.summary.totalBytes, String(fiftyGb + 10 * 1024 ** 3), "billing usage history remains intact");

  // Pass 2: raw usage reaches 100 GB (+50 GB since restore) -> automatically re-triggers FUP!
  const pass2 = await fupService.evaluateRows([baseRow], new Map([[42, fiftyGb * 2]]), {
    query: async () => ({ rows: [] }),
    router: fakeRouter,
    today,
    tenantId: 2
  });
  assert.equal(pass2.throttled, 1, "must automatically re-trigger FUP after consuming another full cap");
  assert.deepEqual(routerCalls, [["ensure", "10018-FUP"], ["swap", "10018", "10018-FUP"], ["kick", "10018"]]);
});

test("Part 3: Reseller voucher wholesale accounting posts balanced 2300/1100 -> 4010 (+ optional 2100) and excludes reseller_voucher from retail claim sales", async () => {
  const gl = require("../services/glService");
  const { recordWholesaleIssuanceAccounting } = require("../services/resellerVoucherIssuanceService");

  // 1. Prepaid wholesale entry: DR 2300 / CR 4010
  const prepaidEntry = gl.resellerIssuanceEntry({ tenantId: 2, sourceId: "reseller-batch:b1", amount: 80, billingMode: "prepaid" });
  assert.equal(prepaidEntry.sourceType, "reseller_issuance");
  assert.deepEqual(prepaidEntry.lines, [{ code: "2300", debitCents: 8000 }, { code: "4010", creditCents: 8000 }]);

  // 2. Postpaid wholesale entry: DR 1100 / CR 4010
  const postpaidEntry = gl.resellerIssuanceEntry({ tenantId: 2, sourceId: "reseller-batch:b2", amount: 80, billingMode: "postpaid" });
  assert.deepEqual(postpaidEntry.lines, [{ code: "1100", debitCents: 8000 }, { code: "4010", creditCents: 8000 }]);

  // 3. VAT split applies to reseller_issuance ONLY when Hotspot VAT is enabled
  const postedLines = [];
  const fakeGlQuery = async (sql, params = []) => {
    if (sql.includes("FROM gl_journal_entries WHERE")) return { rows: [] };
    if (sql.includes("FROM gl_closed_periods")) return { rows: [] };
    if (sql.includes("FROM invoices WHERE")) return { rows: [] };
    if (sql.includes("FROM tax_rates")) return { rows: [{ rate_bp: 500, is_inclusive: true }] };
    if (sql.includes("INSERT INTO gl_journal_entries")) return { rows: [{ id: 77 }] };
    if (sql.includes("INSERT INTO gl_journal_lines")) {
      postedLines.push({ code: params[2], debit: params[3], credit: params[4] });
      return { rowCount: 1, rows: [] };
    }
    return { rows: [], rowCount: 1 };
  };
  await gl.postEntry(fakeGlQuery, { ...prepaidEntry, includeHotspotVat: true });
  const sumD = postedLines.reduce((s, l) => s + l.debit, 0);
  const sumC = postedLines.reduce((s, l) => s + l.credit, 0);
  assert.equal(sumD, 8000);
  assert.equal(sumC, 8000);
  assert.ok(postedLines.some((l) => l.code === "2300" && l.debit === 8000));
  assert.ok(postedLines.some((l) => l.code === "2100" && l.credit > 0));
  assert.ok(postedLines.some((l) => l.code === "4010" && l.credit > 0 && l.credit < 8000));

  // 4. recordWholesaleIssuanceAccounting writes idempotent reseller_wholesale transaction + GL entry
  const txQueries = [];
  const glEntries = [];
  const acc = await recordWholesaleIssuanceAccounting({
    tenantId: 2,
    batchKey: "batch-uuid-1",
    resellerId: 41,
    popName: "Main POP",
    profileKey: "Daily-100",
    quantity: 1,
    wholesaleTotal: "80.00",
    billingMode: "prepaid",
    actorUserId: "41",
    query: async (sql, params) => { txQueries.push({ sql, params }); return { rows: [{ id: 501 }] }; },
    glService: {
      resellerIssuanceEntry: gl.resellerIssuanceEntry,
      async postSafely(entry) { glEntries.push(entry); return { posted: true }; }
    }
  });
  assert.equal(acc.recorded, true);
  assert.equal(acc.trxId, "RESELLER-BATCH-batch-uuid-1");
  assert.equal(acc.txRecorded, true);
  assert.equal(acc.glPosted, true);
  assert.match(txQueries[0].sql, /'reseller_wholesale'/);
  assert.equal(txQueries[0].params[1], 80);
  assert.equal(txQueries[0].params[5], 2);
  assert.equal(glEntries[0].sourceType, "reseller_issuance");
  assert.equal(glEntries[0].sourceId, "reseller-batch:batch-uuid-1");

  // 5. End-user claim and expiry worker both exclude reseller_voucher from retail recordHotspotVoucherSale
  const authSrc = read("controllers/hotspotAuthController.js");
  assert.match(authSrc, /!\["admin_voucher","reseller_voucher"\]\.includes\(claimed\.subscriberType\)/);
  const cleanupSrc = read("jobs/hotspotExpirationCleanup.js");
  assert.match(cleanupSrc, /subscriber_type \|\| ""\)\.toLowerCase\(\) !== "reseller_voucher"/);
  const glSrc = read("services/glService.js");
  assert.match(glSrc, /COALESCE\(t\.sale_type,''\) <> 'reseller_wholesale'/);
  assert.match(glSrc, /COALESCE\(t\.trx_id,''\) NOT LIKE 'RESELLER-BATCH-%'/);
});

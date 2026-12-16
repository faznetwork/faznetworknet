"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const reportController = require("../controllers/reportController");

test("buildCollectionQueries enforces tenant isolation, Asia/Dhaka dates, and prevents stale/expired hotspot fan-out", () => {
  assert.throws(() => reportController.buildCollectionQueries({}), /tenant_id is required/);
  assert.throws(() => reportController.buildCollectionQueries({ tenantId: 0 }), /tenant_id is required/);

  const q = reportController.buildCollectionQueries({
    tenantId: 7,
    from: "2026-12-01",
    to: "2026-12-16",
    method: "bkash",
    service: "all"
  });
  assert.equal(q.params[0], 7);
  assert.ok(q.params.includes("2026-12-01"));
  assert.ok(q.params.includes("2026-12-16"));
  assert.ok(q.params.includes("bkash"));

  for (const sql of [q.rowsSql, q.summarySql, q.breakdownSql]) {
    assert.match(sql, /t\.tenant_id=\$1/);
    assert.match(sql, /LOWER\(t\.status\) IN \('processed','paid'\)/);
    assert.match(sql, /t\.matched_username IS NOT NULL/);
    assert.match(sql, /t\.amount > 0/);
    assert.match(sql, /COALESCE\(t\.claim_flow,''\) <> 'wallet'/);
    assert.match(sql, /COALESCE\(t\.trx_id,''\) NOT LIKE 'WALLET-%'/);
    assert.match(sql, /AT TIME ZONE 'Asia\/Dhaka'/);
    // Must use LATERAL LIMIT 1 joins keyed by transaction_id / voucher_id (never raw username join on hotspot_vouchers).
    assert.match(sql, /LEFT JOIN LATERAL \(SELECT hp\.transaction_id,hp\.voucher_id,hp\.profile,hp\.amount FROM hotspot_voucher_payments hp WHERE hp\.transaction_id=t\.id AND hp\.tenant_id=t\.tenant_id LIMIT 1\) hp ON TRUE/);
    assert.ok(!sql.includes("LOWER(v.username)=LOWER(t.matched_username)"), "must not join hotspot_vouchers by raw username");
    assert.match(sql, /'expired','expired_profile','expired-profile'/);
    // Must wrap claim_flow with COALESCE so NULL claim_flow PPPoE rows are not dropped by SQL NOT(UNKNOWN).
    assert.match(sql, /COALESCE\(t\.claim_flow,''\) IN \('hotspot','manual_hotspot'\)/);
  }
  assert.match(q.breakdownSql, /GROUP BY 1,2 ORDER BY total DESC/);
});

test("glController & glService enforce strict tenant_id (no || 1 fallback) and Asia/Dhaka boundaries with unified Revenue vs Expense totals", async () => {
  const glCtrlSrc = read("controllers/glController.js");
  const glSvcSrc = read("services/glService.js");
  const rptCtrlSrc = read("controllers/reportController.js");

  assert.ok(!/tenantId\s*=.*\|\|\s*1/.test(glCtrlSrc), "glController must not have || 1 tenant fallback");
  assert.ok(!glCtrlSrc.includes("getUTCFullYear"), "glController must use Asia/Dhaka, not UTC");
  assert.match(glCtrlSrc, /AT TIME ZONE 'Asia\/Dhaka'/);
  assert.match(glCtrlSrc, /monthPppoeIncomeCents/);
  assert.match(glCtrlSrc, /monthHotspotIncomeCents/);
  assert.match(glCtrlSrc, /monthNetProfitCents:\s*monthIncomeCents - monthExpenseCents/);
  assert.match(glCtrlSrc, /bankCents/);
  assert.match(glCtrlSrc, /mfsCents/);

  assert.match(glSvcSrc, /\(NOW\(\) AT TIME ZONE 'Asia\/Dhaka'\)::date/);
  assert.match(glSvcSrc, /t\.matched_username IS NOT NULL/);
  assert.match(glSvcSrc, /vat_amount_cents/);

  // Expenses endpoint preserves VAT and cash handovers enforce tenant_id
  assert.match(rptCtrlSrc, /COALESCE\(vat_amount_cents,0\)::bigint AS vat_amount_cents/);
  assert.match(rptCtrlSrc, /FROM staff_cash_handovers\s+WHERE tenant_id=\$1/);
  assert.match(rptCtrlSrc, /WHERE id=\$1 AND tenant_id=\$3 AND status='pending'/);
});

test("Accounts & Expenses sidebar & view consolidation: 1 menu, 6 clean ISP sub-items (incl. VAT Return), zero duplicates", () => {
  const expectedHrefs = [
    "/admin/accounts#dashboard",
    "/admin/accounts#revenue",
    "/admin/accounts#expenses",
    "/admin/accounts#handover",
    "/admin/accounts#vat-return",
    "/admin/accounts#ledger"
  ];
  for (const file of ["views/admin.ejs", "views/partials/admin-shell-open.ejs"]) {
    const src = read(file);
    const sb = src.slice(src.indexOf('class="sidebar-menu"'), src.indexOf("drawer-account"));
    assert.ok(!sb.includes('data-key="menu_expenses"'), file + " must not have duplicate top-level Expenses menu");
    assert.ok(!sb.includes('href="/admin/expenses/all"'), file + " must not have /admin/expenses/all");
    assert.ok(!sb.includes('href="/admin/expenses/add"'), file + " must not have /admin/expenses/add");
    assert.ok(!sb.includes('href="/admin/reports/collection"'), file + " must not duplicate Collection Report in Reports");
    assert.ok(!sb.includes('href="/admin/reports/expenses"'), file + " must not duplicate Expense Sheet in Reports");
    assert.ok(!sb.includes('href="/admin/reports/cash-handovers"'), file + " must not duplicate Cash Handover in Reports");
    assert.ok(!sb.includes('href="/admin/reports/vat-return"'), file + " must not duplicate VAT Return in Reports");
    for (const href of expectedHrefs) {
      assert.equal((sb.match(new RegExp('href="' + href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '"', "g")) || []).length, 1, file + " missing or duplicated " + href);
    }
    const accMenuStart = sb.indexOf('data-key="menu_accounts"');
    const accSubmenu = sb.slice(sb.indexOf('<ul class="submenu">', accMenuStart), sb.indexOf('</ul>', accMenuStart));
    const subLinks = [...accSubmenu.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(subLinks, expectedHrefs, file + " Accounts & Expenses must have exactly the 6 ISP sub-items");
  }

  // accounts.ejs keeps only the 4 ledger sub-tabs (hidden by default outside #ledger)
  const accView = read("views/accounts.ejs");
  assert.ok(accView.includes('id="accTabs"') && accView.includes('d-none'), "accounts.ejs #accTabs must be hidden outside Accounting Ledger");
  for (const tab of ["journal", "chart", "reports", "period"]) {
    assert.ok(accView.includes('data-tab="' + tab + '"'), "accounts.ejs missing ledger sub-tab " + tab);
  }
  for (const removedTopTab of ["dashboard", "revenue", "expenses", "handover", "handovers"]) {
    assert.ok(!accView.includes('data-tab="' + removedTopTab + '"'), "accounts.ejs must not show redundant top tab " + removedTopTab);
  }
  assert.ok(accView.includes('id="accExpenseModal"'), "accounts.ejs missing expense modal");
  assert.ok(accView.includes('id="accExpVat"'), "accounts.ejs missing VAT input");

  // Verify admin-shell activeHrefFor syncs all 5 hashes, ledger sub-hashes, and legacy paths
  global.window = { __fazAdminShellBound: false, innerWidth: 1200, addEventListener() {} };
  global.document = { readyState: "loading", addEventListener() {} };
  delete require.cache[require.resolve("../public/js/admin-shell.js")];
  const { activeHrefFor } = require("../public/js/admin-shell.js");
  assert.equal(activeHrefFor("/admin/accounts", ""), "/admin/accounts#dashboard");
  assert.equal(activeHrefFor("/admin/accounts", "#dashboard"), "/admin/accounts#dashboard");
  assert.equal(activeHrefFor("/admin/accounts", "#revenue"), "/admin/accounts#revenue");
  assert.equal(activeHrefFor("/admin/accounts", "#expenses"), "/admin/accounts#expenses");
  assert.equal(activeHrefFor("/admin/accounts", "#handover"), "/admin/accounts#handover");
  assert.equal(activeHrefFor("/admin/accounts", "#handovers"), "/admin/accounts#handover");
  assert.equal(activeHrefFor("/admin/accounts", "#vat-return"), "/admin/accounts#vat-return");
  for (const h of ["#ledger", "#journal", "#chart", "#reports", "#period", "#close"]) {
    assert.equal(activeHrefFor("/admin/accounts", h), "/admin/accounts#ledger");
  }
  assert.equal(activeHrefFor("/admin/reports/collection", ""), "/admin/accounts#revenue");
  assert.equal(activeHrefFor("/reports/collection", ""), "/admin/accounts#revenue");
  assert.equal(activeHrefFor("/admin/reports/vat-return", ""), "/admin/accounts#vat-return");
  assert.equal(activeHrefFor("/reports/vat-return", ""), "/admin/accounts#vat-return");
  assert.equal(activeHrefFor("/admin/expenses/all", ""), "/admin/accounts#expenses");
  assert.equal(activeHrefFor("/admin/reports/expenses", ""), "/admin/accounts#expenses");
  assert.equal(activeHrefFor("/admin/reports/cash-handovers", ""), "/admin/accounts#handover");
  delete global.window; delete global.document;

  // Verify server redirects legacy collection & vat-return routes and accounts.js has Print + Manual VAT Rate UI
  const server = read("server.js");
  assert.match(server, /app\.get\("\/admin\/reports\/collection"[\s\S]*?res\.redirect\(302,"\/admin\/accounts#revenue"\)/);
  assert.match(server, /app\.get\("\/reports\/collection"[\s\S]*?res\.redirect\(302,"\/admin\/accounts#revenue"\)/);
  assert.match(server, /app\.get\("\/admin\/reports\/vat-return"[\s\S]*?res\.redirect\(302,"\/admin\/accounts#vat-return"\)/);
  assert.match(server, /app\.get\("\/reports\/vat-return"[\s\S]*?res\.redirect\(302,"\/admin\/accounts#vat-return"\)/);
  const accJs = read("public/js/accounts.js");
  assert.ok(accJs.includes('id="revPrint"'), "accounts.js must include Print button in Income / Revenue");
  assert.ok(accJs.includes('id="accTaxForm"'), "accounts.js must include Manual VAT Rate form in #vat-return");
  assert.ok(accJs.includes('id="accTaxHotspot"'), "accounts.js must include Include Hotspot in VAT toggle");
  assert.ok(accJs.includes('id="accVatRecalc"'), "accounts.js must render Recalculate from Effective Date button");
  assert.ok(accJs.includes("gl2100NetPayableCents"), "accounts.js must display GL 2100 reconciliation");
  assert.ok(accJs.includes('titleEl.setAttribute("data-key", titleKey)'), "accounts.js must sync data-key on #accSectionTitle so FazI18n.apply never overwrites heading");
  assert.ok(accJs.includes('"vat-return": ["vat_return", "VAT Return"'), "accounts.js must map #vat-return heading to vat_return key");
  assert.ok(read("views/reports.ejs").includes(".reports-shell .filter:empty{display:none}"), "reports.ejs must hide empty filter bar");

  // i18n parity
  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  assert.equal(en.menu_accounts, "Accounts & Expenses");
  assert.equal(en.accounts_ledger, "Accounting Ledger");
});

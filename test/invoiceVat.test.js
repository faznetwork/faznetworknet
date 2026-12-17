"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const { computeVat, vatReturnCsv } = require("../services/invoiceService");

test("computeVat: default 0% leaves totals unchanged", () => {
  assert.deepEqual(computeVat(50000, 0, true), { subtotalCents: 50000, vatCents: 0, totalCents: 50000, rateBp: 0 });
});
test("computeVat: inclusive extracts VAT, total equals charged", () => {
  const r = computeVat(10500, 500, true); // 5% inside 105.00
  assert.equal(r.totalCents, 10500); assert.equal(r.vatCents, 500); assert.equal(r.subtotalCents, 10000);
});
test("computeVat: exclusive adds VAT on top", () => {
  const r = computeVat(10000, 1500, false);
  assert.equal(r.vatCents, 1500); assert.equal(r.totalCents, 11500);
});
test("issueInvoice: sequential number, idempotent source, line written", async () => {
  const { issueInvoice } = require("../services/invoiceService");
  const calls = [];
  let existing = null;
  const q = async (sql, params) => {
    calls.push(sql);
    if (sql.includes("FROM invoices WHERE tenant_id=$1 AND source_type")) return { rows: existing ? [existing] : [] };
    if (sql.includes("FROM tax_rates")) return { rows: [{ rate_bp: 500, is_inclusive: true, name: "VAT" }] };
    if (sql.includes("MAX(seq)")) return { rows: [{ next: 7 }] };
    if (sql.startsWith("INSERT INTO invoices")) {
      existing = { id: 9, invoice_number: params[2], seq: params[3], subtotal_cents: params[6], vat_cents: params[8], total_cents: params[9], paid_cents: params[10], status: params[11] };
      return { rows: [existing] };
    }
    return { rows: [] };
  };
  const args = { tenantId: 2, customer: { id: 5, username: "u1", package_name: "Home" }, amount: 105, paidAmount: 105, sourceType: "transaction", sourceId: "TX1", query: q, withTransaction: null };
  const inv = await issueInvoice(args);
  assert.match(inv.invoice_number, /^INV-\d{6}-000007$/);
  assert.equal(inv.total_cents, 10500); assert.equal(inv.vat_cents, 500); assert.equal(inv.status, "paid");
  const again = await issueInvoice(args);
  assert.equal(again.id, 9);
  assert.equal(calls.filter((s) => s.startsWith("INSERT INTO invoice_lines")).length, 1);
});
test("vatReturnCsv shape", () => {
  const csv = vatReturnCsv({ month: "2026-12", invoices: 2, subtotalCents: 10000, vatCollectedCents: 500, totalCents: 10500, paidCents: 10500, vatPaidCents: 100, netPayableCents: 400 });
  assert.match(csv, /2026-12,2,100\.00,5\.00,105\.00,105\.00,1\.00,4\.00/);
});
test("schema/init/scope/routes/UI wiring", () => {
  const schema = read("db/schema.sql"), init = read("db/init.js"), scope = read("services/tenantSqlScope.js");
  for (const tbl of ["tax_rates", "invoices", "invoice_lines"]) {
    assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${tbl}`));
    assert.ok(scope.includes(`"${tbl}"`), tbl + " in tenant scope");
  }
  assert.match(init, /syncInvoiceVatTables/);
  assert.match(schema, /vat_amount_cents/);
  assert.match(read("routes/settingsRoutes.js"), /"\/tax"/);
  assert.match(read("routes/reportRoutes.js"), /vat-return/);
  assert.match(read("views/admin.ejs"), /tax-settings\.js\?v=vat-main-content-20261214/);
  assert.doesNotMatch(read("views/reports.ejs"), /tax-settings\.js/);
  assert.doesNotMatch(read("views/admin.ejs"), /tax-settings\.js\?v=pr3-vat-20261213/);
  const cc = read("controllers/customerController.js");
  assert.match(cc, /ensurePersistentInvoice/);
  assert.doesNotMatch(cc, /vatPercent = Number\(req\.(query|body)/);
  assert.match(cc, /issueInvoiceSafe/);
  assert.match(read("controllers/paymentController.js"), /issueInvoiceSafe/);
  const en = JSON.parse(read("public/locales/en.json")), bn = JSON.parse(read("public/locales/bn.json"));
  assert.equal(Object.keys(en).length, Object.keys(bn).length);
  assert.ok(en.vat_return && bn.vat_return && en.tax_settings && bn.tax_settings);
});
test("PDF renders stored invoice totals", async () => {
  const { generateInvoicePdfBuffer } = require("../services/invoicePdfService");
  const buf = await generateInvoicePdfBuffer({
    customer: { id: 5, username: "u1", monthly_bill: 999 },
    invoice: { invoice_number: "INV-202612-000007", subtotal_cents: 10000, tax_rate_bp: 500, vat_cents: 500, total_cents: 10500, paid_cents: 10500, status: "paid" },
    settings: { vat_registration_number: "VAT-123" }
  });
  assert.ok(Buffer.isBuffer(buf) && buf.length > 500);
});

test("manual tax_rates (0% when unset/cleared), PPPoE-only VAT, proportional partial VAT, and GL 2100 reconciliation", async () => {
  const invSvc = require("../services/invoiceService");
  const gl = require("../services/glService");
  const taxCtrl = require("../controllers/taxController");

  // 1. Strict tenant_id (no || 1 fallback) in taxController & vatReturn
  assert.ok(!read("controllers/taxController.js").includes("|| 1"), "taxController must not have || 1 fallback");
  assert.throws(() => taxCtrl.tenantIdOf({ tenantId: 0 }), /tenant_id is required/);
  await assert.rejects(() => invSvc.vatReturn(0, "2026-12", async () => ({ rows: [] })), /tenant_id is required/);

  // 2. getDefaultTaxRate requires is_default=TRUE (clearing to 0% disables VAT)
  let capturedRateSql = "";
  const rateNull = await invSvc.getDefaultTaxRate(async (sql) => { capturedRateSql = sql; return { rows: [] }; }, 3, "2026-12-16");
  assert.equal(rateNull, null);
  assert.match(capturedRateSql, /is_default=TRUE/);

  // 3. Proportional VAT on partially_paid invoices
  assert.equal(invSvc.proportionalVatCents(500, 5250, 10500, "partially_paid"), 250);
  assert.equal(invSvc.proportionalVatCents(500, 0, 10500, "issued"), 0);
  assert.equal(invSvc.proportionalVatCents(500, 10500, 10500, "paid"), 500);

  // 4. Hotspot invoice is excluded from Output VAT by default (even when tenant has a 10% rate)
  const hsCalls = [];
  const hsQ = async (sql, params) => {
    hsCalls.push(sql);
    if (sql.includes("FROM tax_rates")) return { rows: [{ rate_bp: 1000, is_inclusive: true, name: "VAT 10%" }] };
    if (sql.includes("MAX(seq)")) return { rows: [{ next: 1 }] };
    if (sql.startsWith("INSERT INTO invoices")) {
      return { rows: [{ id: 1, invoice_number: params[2], seq: params[3], subtotal_cents: params[6], vat_cents: params[8], total_cents: params[9], paid_cents: params[10], status: params[11] }] };
    }
    return { rows: [] };
  };
  const hsInv = await invSvc.issueInvoice({ tenantId: 2, customer: { id: 9, username: "mac1" }, amount: 110, paidAmount: 110, sourceType: "hotspot", sourceId: "HS1", query: hsQ, withTransaction: null });
  assert.equal(hsInv.vat_cents, 0, "Hotspot invoice must have 0 VAT by default");

  // 5. GL 2100 posts Output VAT on PPPoE (4000) and excludes Hotspot (4010) by default, matching VAT Return 100%
  const postedLines = [];
  const glMock = async (sql, params) => {
    if (/FROM gl_journal_entries WHERE tenant_id=\$1 AND source_type/.test(sql)) return { rows: [] };
    if (/FROM gl_closed_periods/.test(sql)) return { rows: [] };
    if (/FROM invoices WHERE tenant_id=\$1 AND source_id/.test(sql)) return { rows: [] };
    if (/FROM tax_rates/.test(sql)) return { rows: [{ rate_bp: 1000, is_inclusive: true, is_default: true }] };
    if (/INSERT INTO gl_journal_entries/.test(sql)) return { rows: [{ id: 50 }], rowCount: 1 };
    if (/INSERT INTO gl_journal_lines/.test(sql)) {
      postedLines.push({ code: params[2], debit: params[3], credit: params[4] });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  // PPPoE payment ৳110 inclusive @ 10% -> ৳10 (1000 cents) VAT credited to 2100
  await gl.postEntry(glMock, gl.paymentEntry({ tenantId: 2, sourceId: "trx:P1", amount: 110, channel: "bkash", hotspot: false, entryDate: "2026-12-16" }));
  assert.ok(postedLines.some((l) => l.code === "2100" && l.credit === 1000), "PPPoE payment must credit 1000 cents to GL 2100");
  assert.ok(postedLines.some((l) => l.code === "4000" && l.credit === 10000), "PPPoE income reduced by VAT");

  // Hotspot payment ৳110 -> NO credit to 2100 by default
  postedLines.length = 0;
  await gl.postEntry(glMock, gl.paymentEntry({ tenantId: 2, sourceId: "trx:H1", amount: 110, channel: "bkash", hotspot: true, entryDate: "2026-12-16" }));
  assert.ok(!postedLines.some((l) => l.code === "2100"), "Hotspot payment must NOT credit GL 2100 by default");
  assert.ok(postedLines.some((l) => l.code === "4010" && l.credit === 11000), "Hotspot income keeps full 11000 cents");

  // 6. vatReturn SQL uses Asia/Dhaka boundaries, excludes Hotspot by default, computes proportional partial VAT, and reconciles with GL 2100
  const vatSqls = [];
  const report = await invSvc.vatReturn(2, "2026-12", async (sql) => {
    vatSqls.push(sql);
    if (sql.includes("FROM invoices")) {
      return { rows: [{ invoices: 2, subtotal_cents: 20000, vat_collected_cents: 1000, total_cents: 21000, paid_cents: 15750 }] };
    }
    if (sql.includes("FROM expenses")) return { rows: [{ vat_paid_cents: 300 }] };
    if (sql.includes("FROM gl_journal_lines")) return { rows: [{ net_cents: 700 }] };
    return { rows: [] };
  });
  assert.equal(report.vatCollectedCents, 1000);
  assert.equal(report.vatPaidCents, 300);
  assert.equal(report.netPayableCents, 700);
  assert.equal(report.gl2100NetPayableCents, 700);
  assert.equal(report.netPayableCents, report.gl2100NetPayableCents);
  const invSql = vatSqls.find((s) => s.includes("FROM invoices"));
  assert.match(invSql, /AT TIME ZONE 'Asia\/Dhaka'/);
  assert.match(invSql, /NOT IN \('hotspot','hotspot_sale','manual_hotspot'\)/);
  assert.match(invSql, /ROUND\(\(vat_cents::numeric \* GREATEST\(0, paid_cents\)::numeric\) \/ total_cents::numeric\)/);
});

test("recalculateVatFromEffective formats pg Date objects as Asia/Dhaka YYYY-MM-DD (never 'Tue Dec 01') and uses SAVEPOINT", async () => {
  const invSvc = require("../services/invoiceService");
  const seenDates = [];
  const seenSql = [];
  const fakeQ = async (sql, params = []) => {
    seenSql.push(String(sql));
    if (String(sql).includes("FROM tax_rates")) {
      // Simulate pg returning a JS Date object for DATE '2026-12-01' in Asia/Dhaka (UTC+6)
      return { rows: [{ id: 6, rate_bp: 500, is_inclusive: true, is_default: true, effective_from: new Date("2026-11-30T18:00:00.000Z") }] };
    }
    if (params.length >= 2 && typeof params[1] === "string" && String(sql).includes("::date")) {
      seenDates.push(params[1]);
    }
    if (String(sql).includes("FROM invoices")) return { rows: [] };
    return { rows: [] };
  };
  const res = await invSvc.recalculateVatFromEffective(1, {
    query: fakeQ,
    withTransaction: (fn) => fn({ query: fakeQ })
  });
  assert.equal(res.effectiveFrom, "2026-12-01");
  assert.equal(res.invoicesUpdated, 0);
  assert.equal(res.glUpdated, 0);
  assert.ok(seenDates.length >= 2);
  for (const d of seenDates) {
    assert.equal(d, "2026-12-01", "date param must be ISO YYYY-MM-DD, got " + d);
  }
  assert.ok(seenSql.some((s) => s.includes("SAVEPOINT sp_vat_backfill")), "optional backfill must use SAVEPOINT inside transaction");
});

test("retroactive recalculation updates invoice VAT and GL 2100 balanced", async () => {
  const invSvc = require("../services/invoiceService");
  const calls = [];
  const q = async (sql, params) => {
    calls.push(sql);
    if (sql.includes("FROM tax_rates")) return { rows: [{ rate_bp: 500, is_inclusive: true, effective_from: "2026-12-01" }] };
    if (sql.includes("INSERT INTO invoices")) return { rows: [] };
    if (sql.includes("FROM invoices")) return { rows: [{ id: 1, source_id: "T1", subtotal_cents: 50000, vat_cents: 0, total_cents: 50000, paid_cents: 50000, status: "paid" }] };
    if (sql.includes("FROM gl_journal_entries")) return { rows: [{ id: 9 }] };
    if (sql.includes("FROM gl_journal_lines")) return { rows: [{ id: 11, code: "4000", credit_cents: 50000 }] };
    return { rows: [], rowCount: 1 };
  };
  const r = await invSvc.recalculateVatFromEffective(1, { query: q, withTransaction: null });
  assert.equal(r.updated, 1);
  assert.equal(r.glAdjusted, 1);
  // 50000 inclusive 5% => vat 2381 (50000-47619)
  assert.ok(calls.some((s) => s.includes("UPDATE invoices")));
  assert.ok(calls.some((s) => s.includes("code='2100'")));
});

test("recalculateVatFromEffective backfill assigns distinct sequential seq values under advisory lock (never hardcoded 0)", async () => {
  const invSvc = require("../services/invoiceService");
  const seenSql = [];
  const fakeQ = async (sql) => {
    seenSql.push(String(sql));
    if (String(sql).includes("FROM tax_rates")) {
      return { rows: [{ id: 6, rate_bp: 500, is_inclusive: true, is_default: true, effective_from_iso: "2026-12-01" }] };
    }
    if (String(sql).includes("FROM invoices")) return { rows: [] };
    return { rows: [] };
  };
  await invSvc.recalculateVatFromEffective(1, {
    query: fakeQ,
    withTransaction: (fn) => fn({ query: fakeQ })
  });
  const lockSql = seenSql.find((s) => s.includes("pg_advisory_xact_lock"));
  assert.ok(lockSql, "backfill must acquire invoice-seq advisory lock");
  const backfillSql = seenSql.find((s) => s.includes("INSERT INTO invoices"));
  assert.ok(backfillSql, "backfill INSERT INTO invoices must run");
  assert.match(backfillSql, /COALESCE\(MAX\(seq\),\s*0\)/i, "backfill must base seq on MAX(seq)");
  assert.match(backfillSql, /ROW_NUMBER\(\)\s+OVER\s*\(/i, "backfill must assign distinct sequential seq values per row");
  assert.doesNotMatch(backfillSql, /'INV-BF-'\s*\|\|\s*t\.id,\s*0\s*,/, "backfill must never hardcode seq = 0");
});

test("vatReturn hotspot breakdown when enabled", async () => {
  const invSvc = require("../services/invoiceService");
  const q = async (sql) => {
    if (sql.includes("FROM tax_rates")) return { rows: [{ rate_bp: 500, is_inclusive: true }] };
    if (sql.includes("FROM transactions")) return { rows: [{ c: 2, total: 105 }] };
    if (sql.includes("FROM invoices")) return { rows: [{ invoices: 1, subtotal_cents: 47619, vat_collected_cents: 2381, total_cents: 50000, paid_cents: 50000 }] };
    if (sql.includes("FROM expenses")) return { rows: [{ vat_paid_cents: 0 }] };
    return { rows: [{ net_cents: 2881 }] };
  };
  const r = await invSvc.vatReturn(1, "2026-12", q, { includeHotspotVat: true });
  assert.equal(r.hotspot.count, 2);
  assert.equal(r.hotspot.vatCents, 500);
  assert.equal(r.pppoe.vatCents, 2381);
  assert.equal(r.vatCollectedCents, 2881);
});

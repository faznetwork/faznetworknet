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
  assert.match(read("views/reports.ejs"), /tax-settings\.js\?v=vat-main-content-20261214/);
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

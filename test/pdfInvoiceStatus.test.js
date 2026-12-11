"use strict";

// PDF invoice PAID / UNPAID must use the exact same billing truth as
// Customer 360 (utils/billingStatus: future expiration_date = Paid /
// Active). Regression: a Paid / Active customer whose stored
// billing_status column was never flipped to 'paid' (admin/wallet renew,
// migration edit) used to get an UNPAID invoice.

const test = require("node:test");
const assert = require("node:assert/strict");
const invoicePdfService = require("../services/invoicePdfService");
const { resolveInvoicePaymentStatus } = invoicePdfService;

const DAY = 86400000;
function dateStr(offsetDays) {
  return new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);
}

const BRAND = { company_name: "FAZ NETWORK", support_phone: "01339932887" };
const SETTINGS = { mfs_bkash_number: "01700000001" };

function customer(overrides = {}) {
  return {
    id: 7,
    username: "10007",
    full_name: "Test Customer",
    phone: "01700000007",
    package_name: "45Mbps",
    monthly_bill: 700,
    status: "active",
    billing_status: "unpaid",
    expiration_date: dateStr(20),
    ...overrides,
  };
}

// PDFKit writes text as hex strings in TJ arrays inside a Flate-compressed
// content stream; inflate and decode to recover the rendered text.
function extractPdfText(buf) {
  const zlib = require("node:zlib");
  let text = "";
  let pos = 0;
  while (true) {
    const sIdx = buf.indexOf(Buffer.from("stream"), pos);
    if (sIdx < 0) break;
    let start = sIdx + 6;
    if (buf[start] === 13) start++;
    if (buf[start] === 10) start++;
    const eIdx = buf.indexOf(Buffer.from("endstream"), start);
    if (eIdx < 0) break;
    let end = eIdx;
    if (buf[end - 1] === 10) end--;
    if (buf[end - 1] === 13) end--;
    try {
      const dec = zlib.inflateSync(buf.slice(start, end)).toString("latin1");
      for (const m of dec.matchAll(/<([0-9a-fA-F]+)>/g)) {
        text += Buffer.from(m[1], "hex").toString("latin1");
      }
    } catch (_) { /* not a flate stream */ }
    pos = eIdx + 9;
  }
  return text;
}

test("resolver: active customer with future expiry is PAID even when billing_status column says unpaid", () => {
  // The exact bug: Customer 360 shows Paid / Active, PDF showed UNPAID.
  const r = resolveInvoicePaymentStatus(customer(), null);
  assert.equal(r.isPaid, true);
  assert.equal(r.reason, "active");
});

test("resolver: expiring soon (1-3 days left) is still PAID for the current cycle", () => {
  assert.equal(resolveInvoicePaymentStatus(customer({ expiration_date: dateStr(2) }), null).isPaid, true);
});

test("resolver: qualifying processed/PAID/completed/success payment for the current cycle is PAID", () => {
  for (const status of ["PAID", "paid", "processed", "completed", "success"]) {
    const payment = { status, channel: "bkash", trx_id: "BK1", amount: 700, created_at: new Date(Date.now() - 2 * DAY) };
    // Even with the expiry not yet extended (still yesterday).
    const r = resolveInvoicePaymentStatus(customer({ expiration_date: dateStr(-1) }), payment);
    assert.equal(r.isPaid, true, `status ${status} must qualify`);
    assert.equal(r.reason, "payment");
  }
});

test("resolver: stale payment from a previous cycle does not make an expired customer PAID", () => {
  const payment = { status: "processed", channel: "bkash", trx_id: "BKOLD", amount: 700, created_at: new Date(Date.now() - 90 * DAY) };
  const r = resolveInvoicePaymentStatus(customer({ expiration_date: dateStr(-10) }), payment);
  assert.equal(r.isPaid, false);
});

test("resolver: genuinely expired/unpaid customer is UNPAID", () => {
  assert.equal(resolveInvoicePaymentStatus(customer({ expiration_date: dateStr(-5) }), null).isPaid, false);
  assert.equal(resolveInvoicePaymentStatus(customer({ expiration_date: null }), null).isPaid, false);
  // Expiry day itself is expired in Customer 360 / billingCron.
  assert.equal(resolveInvoicePaymentStatus(customer({ expiration_date: dateStr(0) }), null).isPaid, false);
});

test("resolver: suspended/inactive customer is not PAID via the record alone", () => {
  for (const status of ["suspended", "inactive", "expired", "disabled"]) {
    assert.equal(resolveInvoicePaymentStatus(customer({ status }), null).isPaid, false, status);
  }
});

test("resolver: non-qualifying payment statuses never count", () => {
  for (const status of ["pending", "failed", "unmatched", "processing", ""]) {
    const payment = { status, channel: "bkash", trx_id: "BKX", amount: 700, created_at: new Date() };
    assert.equal(resolveInvoicePaymentStatus(customer({ expiration_date: dateStr(-1) }), payment).isPaid, false, status);
  }
});

test("invoice PDF: Paid / Active customer renders PAID badge, Total Paid and Balance Due BDT 0.00", async () => {
  const payment = { status: "processed", channel: "bkash", trx_id: "BK9876543210", amount: 700, created_at: new Date(Date.now() - 2 * DAY) };
  const buf = await invoicePdfService.generateInvoicePdfBuffer({
    customer: customer(), payment, brand: BRAND, settings: SETTINGS,
  });
  const text = extractPdfText(buf);
  assert.ok(text.includes("PAID"), "PAID badge missing");
  assert.ok(!text.includes("UNPAID"), "UNPAID must not appear for a Paid / Active customer");
  assert.ok(text.includes("Total Paid"), "Total Paid missing");
  assert.ok(text.includes("Balance Due"), "Balance Due missing");
  assert.ok(text.includes("BDT 0.00"), "Balance Due BDT 0.00 missing");
  assert.ok(text.includes("BK9876543210"), "payment TrxID missing");
  assert.ok(text.includes("bKash"), "payment method missing");
});

test("invoice PDF: admin-renewed customer without a payment row still renders PAID", async () => {
  const buf = await invoicePdfService.generateInvoicePdfBuffer({
    customer: customer(), payment: null, brand: BRAND, settings: SETTINGS,
  });
  const text = extractPdfText(buf);
  assert.ok(text.includes("PAID"), "PAID badge missing");
  assert.ok(!text.includes("UNPAID"), "UNPAID must not appear");
  assert.ok(text.includes("Balance Due"), "Balance Due missing");
  assert.ok(text.includes("BDT 0.00"), "Balance Due BDT 0.00 missing");
});

test("invoice PDF: truly expired/unpaid customer renders UNPAID, Total Due and Payment Instructions", async () => {
  const buf = await invoicePdfService.generateInvoicePdfBuffer({
    customer: customer({ expiration_date: dateStr(-10) }), payment: null, brand: BRAND, settings: SETTINGS,
  });
  const text = extractPdfText(buf);
  assert.ok(text.includes("UNPAID"), "UNPAID badge missing");
  assert.ok(text.includes("Total Due"), "Total Due missing");
  assert.ok(text.includes("Payment Instructions"), "Payment Instructions missing");
  assert.ok(!text.includes("Balance Due"), "Balance Due must not appear on an unpaid invoice");
});

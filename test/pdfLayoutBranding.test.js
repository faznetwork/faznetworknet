"use strict";

// PDF audit regression suite:
//   1. Stripe-style stacked header, with dynamic heightOfString / y cursor so
//      a long Receipt # / Invoice # can never overlap dates or status badge.
//   2. Rendered customer invoice + receipt (long TrxID) across several
//      tenants, with and without logos: zero hardcoded branding, zero leaks.
//   3. SaaS platform invoice branded from ROOT/platform settings only.
//   4. No hardcoded brand/address/helpline/logo in any PDF generator.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const PDFDocument = require("pdfkit");

const db = require("../db");
const appSettings = require("../services/appSettings");
const tenantContext = require("../services/tenantContext");
const pdfBranding = require("../services/pdfBranding");
const invoicePdfService = require("../services/invoicePdfService");
const { computeHeaderLayout, LAYOUT } = require("../services/pdfLayout");
const saasBillingController = require("../controllers/saasBillingController");

const ROOT = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG_B64, "base64");
const LONG_ID = "RCP-202612-CASH17971624669071";
const VERY_LONG_ID = LONG_ID + "-EXTRA-SEGMENT-WITH-A-VERY-LONG-TRXID-12345678901234567890";

const CUSTOMER = {
  id: 7, tenant_id: 2, username: "10007", full_name: "Dulal Uddin",
  phone: "01700000001", email: "dulal@example.com", address: "Bogura",
  package_name: "10Mbps", monthly_bill: 500, status: "active",
  expiration_date: "2027-01-15"
};
const TX = { trx_id: "CASH17971624669071", channel: "cash", amount: 500, created_at: new Date("2026-12-13T10:00:00Z") };

function isPdf(buf) {
  return Buffer.isBuffer(buf) && buf.length > 500 && buf.subarray(0, 5).toString() === "%PDF-";
}
function hasEmbeddedImage(buf) {
  return buf.includes(Buffer.from("/Subtype /Image"));
}
// Inflated stream bodies, sliced by each stream dictionary's /Length.
// Slicing up to "endstream" and trimming trailing CR/LF is wrong: the
// compressed data itself may end in a CR/LF byte, and trimming it makes
// inflate fail ("unexpected end of file") so the whole page text vanishes.
function inflatedStreams(buf) {
  const out = [];
  let pos = 0;
  while (true) {
    const sIdx = buf.indexOf(Buffer.from("\nstream"), pos);
    if (sIdx < 0) break;
    let start = sIdx + 7;
    if (buf[start] === 13) start++;
    if (buf[start] === 10) start++;
    const dict = buf.slice(Math.max(0, sIdx - 512), sIdx).toString("latin1");
    const lengths = [...dict.matchAll(/\/Length (\d+)(?!\s+\d+\s+R)/g)];
    const lenMatch = lengths.length ? lengths[lengths.length - 1] : null;
    const eIdx = buf.indexOf(Buffer.from("endstream"), start);
    if (eIdx < 0) break;
    const end = lenMatch ? start + Number(lenMatch[1]) : eIdx;
    try {
      out.push(zlib.inflateSync(buf.slice(start, end)).toString("latin1"));
    } catch (_) { /* not a flate stream */ }
    pos = eIdx + 9;
  }
  return out;
}
function extractPdfText(buf) {
  let text = "";
  for (const dec of inflatedStreams(buf)) {
    for (const m of dec.matchAll(/<([0-9a-fA-F]+)>/g)) text += Buffer.from(m[1], "hex").toString("latin1");
  }
  return text;
}

// Decode every text-showing operator with its baseline from the real PDF
// content stream. Used to prove the header's right-column text is stacked in
// reading order (number above ISSUE DATE above PAYMENT DATE above the badge).
function textPositions(buf) {
  const out = [];
  for (const dec of inflatedStreams(buf)) {
    try {
      let cur = null;
      for (const line of dec.split("\n")) {
        const tm = line.match(/^1 0 0 1 ([-\d.]+) ([-\d.]+) Tm\s*$/);
        if (tm) {
          if (cur && cur.text) out.push(cur);
          cur = { x: Number(tm[1]), baseline: Number(tm[2]), size: 0, text: "" };
          continue;
        }
        const tf = line.match(/^\/F\d+ ([\d.]+) Tf\s*$/);
        if (tf && cur) { cur.size = Number(tf[1]); continue; }
        const shown = [...line.matchAll(/<([0-9a-fA-F]+)>/g)].map((m) => Buffer.from(m[1], "hex").toString("latin1")).join("");
        if (cur && shown) cur.text += shown;
        if (line.trim() === "ET") {
          if (cur && cur.text) out.push(cur);
          cur = null;
        }
      }
      if (cur && cur.text) out.push(cur);
    } catch (_) { /* not a flate stream */ }
  }
  return out.map((p) => ({ ...p, topY: 841.89 - p.baseline }));
}

const BRAND_FIXTURES = {
  root: [
    ["company_name", "Platform Cloud Ltd"],
    ["office_address", "Level 9, Dhaka"],
    ["support_phone", "01339932887"],
    ["logo_url", "data:image/png;base64," + PNG_B64]
  ],
  2: [
    ["company_name", "Riding ISP"],
    ["office_address", "House 12, Bogura"],
    ["support_phone", "01711111111"],
    ["support_email", "care@riding.test"]
  ],
  3: [
    ["company_name", "Netizen Broadband"],
    ["office_address", "Sirajganj Sadar"],
    ["support_phone", "01822222222"],
    ["logo_url", "data:image/png;base64," + PNG_B64]
  ],
  4: [
    ["company_name", "Delta Fiber"],
    ["support_phone", "01933333333"],
    ["logo_url", "/api/brand-media/logo"]
  ]
};

// Routes db.query by SQL shape. Records brand_asset reads so a test can prove
// the logo lookup is bound to the document's own tenant id.
function brandDbMock(seen = { assets: [] }) {
  return async (sql, params = []) => {
    const s = String(sql || "");
    if (s.includes("FROM tenant_settings")) {
      const rows = BRAND_FIXTURES[Number(params[0])] || [];
      return { rows: rows.map(([key, value]) => ({ key, value })) };
    }
    if (s.includes("FROM app_settings")) {
      return { rows: BRAND_FIXTURES.root.map(([key, value]) => ({ key, value })) };
    }
    if (s.includes("FROM brand_assets")) {
      seen.assets.push([...params]);
      if (Number(params[0]) === 4 && params[1] === "logo") return { rows: [{ mime: "image/png", data: PNG }] };
      return { rows: [] };
    }
    if (s.includes("FROM hotspot_portal_settings")) return { rows: [] };
    if (s.includes("FROM tenants")) return { rows: [{ name: "Fallback Workspace" }] };
    return { rows: [] };
  };
}

function pdfResponse() {
  return {
    headers: {}, statusCode: 200, body: null,
    setHeader(k, v) { this.headers[k] = v; },
    set(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
    send(buf) { this.body = buf; return this; }
  };
}

// ---------------------------------------------------------------------------
// 1. Header geometry (real pdfkit font metrics)
// ---------------------------------------------------------------------------

test("stacked header: logo -> company name -> address/phone/email/BIN, all left aligned", () => {
  const doc = new PDFDocument({ size: "A4", margin: 48 });
  const header = computeHeaderLayout(doc, {
    brand: {
      company_name: "Riding ISP", office_address: "House 12, Bogura",
      support_phone: "01711111111", support_email: "care@riding.test",
      vat_registration_number: "BIN-123"
    },
    doc: { title: "RECEIPT", numberLabel: "Receipt #", number: LONG_ID, status: "PAID" },
    logoHeight: 40
  });
  assert.ok(header.left.length >= 3, "company name + at least two detail lines");
  for (const box of header.left) {
    assert.equal(box.x, LAYOUT.leftColumnX, "left column is a single left-aligned stack");
    assert.equal(box.align, "left");
    assert.ok(box.x + box.width <= LAYOUT.rightColumnX, "left column never enters the right column");
  }
  assert.ok(header.left[0].y >= LAYOUT.top + 40 + 12, "company name starts directly below the logo box");
  assert.equal(header.left[0].kind, "company");
  for (let i = 1; i < header.left.length; i++) {
    assert.ok(header.left[i].y >= header.left[i - 1].y + header.left[i - 1].height, "no left-column overlap");
  }
  doc.end();
});

test("long Receipt / Invoice # wraps and pushes dates + status badge down (no overlap)", () => {
  for (const number of [LONG_ID, VERY_LONG_ID]) {
    const doc = new PDFDocument({ size: "A4", margin: 48 });
    const header = computeHeaderLayout(doc, {
      brand: { company_name: "Riding ISP", office_address: "House 12, Bogura", support_phone: "01711111111" },
      doc: {
        title: "RECEIPT", numberLabel: "Receipt #", number,
        meta: [{ label: "Issue Date", value: "2026-12-13" }, { label: "Payment Date", value: "2026-12-13" }],
        status: "PAID"
      },
      logoHeight: 0
    });
    const ordered = [...header.right].sort((a, b) => a.y - b.y);
    for (let i = 1; i < ordered.length; i++) {
      assert.ok(ordered[i].y >= ordered[i - 1].y + ordered[i - 1].height,
        `right-column box ${i} must start after box ${i - 1} ends (${number})`);
    }
    const numberBox = header.right.find((box) => box.kind === "number");
    assert.ok(numberBox, "the document number is measured");
    assert.ok(numberBox.y + numberBox.width <= LAYOUT.right + 1, "number stays inside the right column");
    assert.ok(header.badge.y >= ordered[ordered.length - 1].y + ordered[ordered.length - 1].height,
      "status badge is below every metadata line");
    assert.ok(header.dividerY >= Math.max(header.leftBottomY, header.rightBottomY),
      "divider clears both columns");
    assert.ok(header.dividerY < 400, "header stays compact even for an extreme ID");
    doc.end();
  }
  const shortDoc = new PDFDocument({ size: "A4", margin: 48 });
  const short = computeHeaderLayout(shortDoc, { doc: { title: "RECEIPT", number: LONG_ID, status: "PAID" } });
  const longDoc = new PDFDocument({ size: "A4", margin: 48 });
  const long = computeHeaderLayout(longDoc, { doc: { title: "RECEIPT", number: VERY_LONG_ID, status: "PAID" } });
  assert.ok(long.right.find((b) => b.kind === "number").height > short.right.find((b) => b.kind === "number").height,
    "heightOfString accounts for every wrapped line");
  assert.ok(long.badge.y > short.badge.y, "badge follows the dynamic y cursor");
  assert.ok(long.dividerY > short.dividerY, "body follows the dynamic y cursor");
  shortDoc.end(); longDoc.end();
});

test("rendered receipt with a long TrxID stacks number, dates and PAID badge in order", async () => {
  const buf = await invoicePdfService.buildTransactionReceiptPdf({
    customer: CUSTOMER, transaction: TX,
    receiptNumber: VERY_LONG_ID,
    brand: { company_name: "Riding ISP", office_address: "House 12, Bogura", support_phone: "01711111111" },
    settings: {}
  });
  assert.ok(isPdf(buf));
  const text = extractPdfText(buf);
  assert.ok(text.includes(VERY_LONG_ID), "the complete long ID is rendered (wrapped cleanly)");
  assert.ok(text.includes("2026-12-13"), "dates are rendered");
  assert.ok(text.includes("PAID"), "status badge is rendered");

  const positions = textPositions(buf).filter((p) => p.x >= 320 && p.topY < 260);
  const numberLines = positions.filter((p) => /^[A-Z0-9-]{12,}$/.test(p.text));
  const issueLabel = positions.find((p) => p.text.includes("ISSUE DATE"));
  const paymentLabel = positions.find((p) => p.text.includes("PAYMENT DATE"));
  const badge = positions.find((p) => p.text === "PAID");
  assert.ok(numberLines.length, "the number text is present in the content stream");
  assert.ok(issueLabel && paymentLabel && badge, "labels and badge are present");
  const numberBottom = Math.max(...numberLines.map((p) => p.topY));
  assert.ok(numberBottom < issueLabel.topY, "Issue Date is BELOW the whole wrapped Receipt #");
  assert.ok(issueLabel.topY < paymentLabel.topY, "Payment Date follows Issue Date");
  assert.ok(paymentLabel.topY < badge.topY, "PAID badge is below the dates");
});

test("customer invoice with a long invoice number and a configured logo also stacks cleanly", async () => {
  const longInvoiceNo = "INV-202612-CASH17971624669071-EXTRA-LONG-REFERENCE-9876543210";
  const buf = await invoicePdfService.generateInvoicePdfBuffer({
    customer: CUSTOMER,
    invoiceNumber: longInvoiceNo,
    brand: {
      company_name: "Netizen Broadband", office_address: "Sirajganj Sadar",
      support_phone: "01822222222", logo_url: "data:image/png;base64," + PNG_B64
    },
    settings: {}
  });
  assert.ok(isPdf(buf));
  assert.ok(hasEmbeddedImage(buf), "configured logo is embedded");
  const text = extractPdfText(buf);
  assert.ok(text.includes("INVOICE"));
  assert.ok(text.includes(longInvoiceNo), "the complete long invoice number is rendered");
  assert.ok(text.includes("Netizen Broadband"));
  const positions = textPositions(buf).filter((p) => p.x >= 320 && p.topY < 280);
  const numberLines = positions.filter((p) => /^[A-Z0-9-]{12,}$/.test(p.text));
  const issueLabel = positions.find((p) => p.text.includes("ISSUE DATE"));
  assert.ok(numberLines.length && issueLabel, "number and dates are present in the content stream");
  assert.ok(Math.max(...numberLines.map((p) => p.topY)) < issueLabel.topY,
    "Issue Date starts below the whole wrapped Invoice #");
});

// ---------------------------------------------------------------------------
// 2. Dynamic branding for customer PDFs across multiple tenants
// ---------------------------------------------------------------------------

test("tenant branding resolves from the customer's tenant_id, even from a root/cron context", async (t) => {
  t.mock.method(db, "query", brandDbMock());
  appSettings.invalidate("all");
  try {
    const resolved = await tenantContext.runWithTenant({ tenantId: 1, isRoot: true, slug: "default" }, () =>
      pdfBranding.resolveDocumentBrand({ customer: { tenant_id: 2 } })
    );
    assert.equal(resolved.tenantId, 2);
    assert.equal(resolved.source, "tenant");
    assert.equal(resolved.brand.company_name, "Riding ISP");
    assert.equal(resolved.brand.office_address, "House 12, Bogura");
    assert.equal(resolved.brand.support_phone, "01711111111");
    assert.equal(resolved.brand.support_email, "care@riding.test");
    assert.equal(resolved.logoUrl, "", "a tenant with no logo has no logo URL at all");
  } finally {
    appSettings.invalidate("all");
  }
});

test("a stale/root brand object can never leak into a tenant PDF", async (t) => {
  t.mock.method(db, "query", brandDbMock());
  appSettings.invalidate("all");
  try {
    const resolved = await pdfBranding.resolveDocumentBrand({
      customer: { tenant_id: 2 },
      brand: {
        company_name: "FAZ NETWORK", office_address: "Maligaon, Sarkar Para, Atwari, Panchagarh",
        support_phone: "01339932887", logo_url: "data:image/png;base64," + PNG_B64
      }
    });
    assert.equal(resolved.brand.company_name, "Riding ISP");
    assert.ok(!JSON.stringify(resolved.brand).includes("FAZ NETWORK"));
    assert.ok(!JSON.stringify(resolved.brand).includes("Maligaon"));
    assert.ok(!JSON.stringify(resolved.brand).includes("01339932887"));
    assert.equal(resolved.logoUrl, "", "root logo is discarded for a tenant document");
  } finally {
    appSettings.invalidate("all");
  }
});

test("customer invoice/receipt PDFs render each tenant's own brand, with no root leakage", async (t) => {
  t.mock.method(db, "query", brandDbMock());
  appSettings.invalidate("all");
  try {
    const invoice = await invoicePdfService.generateInvoicePdfBuffer({ customer: CUSTOMER });
    assert.ok(isPdf(invoice));
    const invoiceText = extractPdfText(invoice);
    for (const own of ["Riding ISP", "House 12, Bogura", "01711111111", "care@riding.test", "BILL TO", "INVOICE"]) {
      assert.ok(invoiceText.includes(own), `invoice must show dynamic value: ${own}`);
    }
    for (const foreign of ["FAZ NETWORK", "Platform Cloud Ltd", "Level 9, Dhaka", "01339932887", "Maligaon"]) {
      assert.ok(!invoiceText.includes(foreign), `invoice must not leak: ${foreign}`);
    }
    assert.ok(!hasEmbeddedImage(invoice), "tenant without a logo must show text branding only");

    const receipt = await invoicePdfService.buildTransactionReceiptPdf({ customer: CUSTOMER, transaction: TX });
    assert.ok(isPdf(receipt));
    const receiptText = extractPdfText(receipt);
    assert.ok(receiptText.includes("Riding ISP"));
    assert.ok(receiptText.includes(LONG_ID), "receipt number from the long TrxID");
    assert.ok(receiptText.includes("Thank you for choosing Riding ISP."), "polite dynamic footer");
    assert.ok(!hasEmbeddedImage(receipt), "no logo fallback for a tenant without a logo");
  } finally {
    appSettings.invalidate("all");
  }
});

test("tenant PDFs with a configured logo embed only that tenant's own asset", async (t) => {
  const seen = { assets: [] };
  t.mock.method(db, "query", brandDbMock(seen));
  appSettings.invalidate("all");
  try {
    const withDataUri = await invoicePdfService.generateInvoicePdfBuffer({ customer: { ...CUSTOMER, tenant_id: 3 } });
    assert.ok(isPdf(withDataUri));
    assert.ok(hasEmbeddedImage(withDataUri), "tenant 3's data-URI logo is embedded");
    assert.ok(extractPdfText(withDataUri).includes("Netizen Broadband"));

    const withDbAsset = await invoicePdfService.buildTransactionReceiptPdf({
      customer: { ...CUSTOMER, tenant_id: 4 }, transaction: TX
    });
    assert.ok(isPdf(withDbAsset));
    assert.ok(hasEmbeddedImage(withDbAsset), "tenant 4's brand_assets logo is embedded");
    assert.ok(extractPdfText(withDbAsset).includes("Delta Fiber"));
    assert.ok(seen.assets.some(([tid, slot]) => tid === 4 && slot === "logo"),
      "brand_assets lookup is bound to tenant 4");
    assert.ok(!seen.assets.some(([tid, slot]) => tid === 1 && slot === "logo"),
      "a tenant PDF never reads the root tenant's logo row");
  } finally {
    appSettings.invalidate("all");
  }
});

test("logo-less and logo-bearing PDFs both render with and without a logo in a stacked header", async (t) => {
  t.mock.method(db, "query", brandDbMock());
  appSettings.invalidate("all");
  try {
    for (const [tenantId, expectedImage] of [[2, false], [3, true], [4, true]]) {
      const buf = await invoicePdfService.generateInvoicePdfBuffer({ customer: { ...CUSTOMER, tenant_id: tenantId } });
      assert.ok(isPdf(buf));
      assert.equal(hasEmbeddedImage(buf), expectedImage, `tenant ${tenantId} logo presence`);
      assert.ok(extractPdfText(buf).includes("BILL TO"));
      assert.ok(extractPdfText(buf).includes("Total"));
    }
  } finally {
    appSettings.invalidate("all");
  }
});

// ---------------------------------------------------------------------------
// 3. SaaS platform invoice: ROOT/platform branding, same stacked layout
// ---------------------------------------------------------------------------

test("SaaS invoice PDF is branded from platform/root settings, never a hardcoded name", async (t) => {
  const invoiceRow = {
    id: 7, tenant_id: 2, invoice_number: "SAAS-202612-000007",
    tenant_name: "Riding ISP", tenant_slug: "ridingisp", owner_email: "owner@riding.test",
    owner_phone: "01711111111", plan_name: "Pro", kind: "upgrade", days: 30,
    subtotal_cents: 200000, proration_credit_cents: 5000, total_cents: 195000,
    paid_cents: 195000, status: "paid", payment_method: "bkash", payment_ref: "BK123",
    created_at: "2026-12-13T10:00:00Z", due_at: "2026-12-20T10:00:00Z", paid_at: "2026-12-13T11:00:00Z"
  };
  t.mock.method(db, "query", async (sql) => {
    const s = String(sql || "");
    if (s.includes("FROM tenant_invoices")) return { rows: [invoiceRow] };
    return brandDbMock()(sql, []);
  });
  appSettings.invalidate("all");
  try {
    // Request comes from the billed tenant's host: the PDF must still carry
    // the PLATFORM brand, not the tenant's brand.
    const res = pdfResponse();
    await tenantContext.runWithTenant({ tenantId: 2, isRoot: false, slug: "ridingisp" }, () =>
      saasBillingController.invoicePdf({ tenantId: 2, params: { id: "7" } }, res)
    );
    assert.equal(res.headers["Content-Type"], "application/pdf");
    assert.ok(isPdf(res.body));
    const text = extractPdfText(res.body);
    for (const expected of ["INVOICE", "Platform Cloud Ltd", "Level 9, Dhaka", "01339932887",
      "BILL TO", "Riding ISP", "ridingisp", "SAAS-202612-000007", "Proration credit",
      "Total Paid", "PAID", "Thank you for choosing Platform Cloud Ltd."]) {
      assert.ok(text.includes(expected), `SaaS invoice must render: ${expected}`);
    }
    assert.ok(!text.includes("FAZ NETWORK"), "no hardcoded platform brand");
    assert.ok(!text.includes("House 12, Bogura"), "billed tenant's address is not the issuer's brand");
    assert.match(res.headers["Content-Disposition"], /Platform-Cloud-Ltd-SAAS-202612-000007\.pdf/);
  } finally {
    appSettings.invalidate("all");
  }
});

// ---------------------------------------------------------------------------
// 4. Source audit: every PDF generator is brand-free and tenant-bound
// ---------------------------------------------------------------------------

test("no PDF generator hardcodes a company name, address, helpline or logo fallback", () => {
  const pdfFiles = [
    "services/invoicePdfService.js",
    "services/pdfLayout.js",
    "services/pdfBranding.js",
    "services/invoicePdfNotification.js",
    "controllers/publicInvoiceController.js",
    "controllers/customerSelfCareController.js",
    "controllers/saasBillingController.js"
    // services/tenantBrand.js exempt: central scrubber holding the root
    // name precisely so tenants never receive it.
  ];
  for (const file of pdfFiles) {
    const src = read(file);
    assert.ok(!src.includes("FAZ NETWORK"), `${file} must not hardcode the platform brand`);
    assert.ok(!src.includes("01339932887"), `${file} must not hardcode a helpline`);
    assert.ok(!src.includes("Maligaon"), `${file} must not hardcode an address`);
  }
  const callSites = [
    "controllers/customerController.js",
    "controllers/customerSelfCareController.js",
    "controllers/publicInvoiceController.js",
    "services/invoicePdfNotification.js",
    "controllers/saasBillingController.js"
  ];
  for (const file of callSites) {
    assert.match(read(file), /resolveDocumentBrand/, `${file} must resolve branding per document`);
  }
  assert.match(read("services/invoicePdfService.js"), /heightOfString|computeHeaderLayout/,
    "the layout uses measured text height, not fixed overlapping rows");
});

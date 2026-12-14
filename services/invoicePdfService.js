"use strict";

// ---------------------------------------------------------------------------
// Customer invoice / receipt PDF builder (and the shared renderer used by the
// SaaS platform invoice). ALL branding is resolved per document by
// services/pdfBranding.js and ALL layout is rendered by services/pdfLayout.js,
// so no PDF in the system has its own hardcoded brand, address, helpline,
// logo fallback or fixed-position metadata block.
// ---------------------------------------------------------------------------

const PDFDocument = require("pdfkit");
const { resolveDocumentBrand, resolveBrandLogoBuffer } = require("./pdfBranding");
const { renderBrandedDocument, computeHeaderLayout } = require("./pdfLayout");
const { evaluateCustomerBillingStatus, parseDateOnlyInDhaka } = require("../utils/billingStatus");

function fmtMoney(v) {
  const n = Number(v || 0);
  return "BDT " + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtDate(v) {
  if (!v) return "—";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v).slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function channelName(channel) {
  const c = String(channel || "").toLowerCase();
  if (c === "cash") return "Cash";
  if (c === "sslcommerz") return "SSLCommerz";
  if (c === "aamarpay") return "aamarPay";
  if (c === "bkash") return "bKash";
  if (c === "nagad") return "Nagad";
  if (c === "rocket") return "Rocket";
  if (c === "upay") return "Upay";
  return channel ? String(channel) : "Payment";
}

function defaultBillTo(customer) {
  const c = customer || {};
  const lines = [];
  if (c.username) lines.push(`Account ID / PPPoE: ${c.username}`);
  if (c.phone) lines.push(`Phone: ${c.phone}`);
  if (c.email) lines.push(`Email: ${c.email}`);
  if (c.address) lines.push(`Address: ${c.address}`);
  return {
    heading: "BILL TO",
    name: String(c.full_name || c.name || c.username || "Subscriber"),
    lines
  };
}

/**
 * Render a branded, stacked-header document and return a PDF Buffer.
 * `tenantId` (or customer.tenant_id) binds the branding to the owner tenant;
 * `platform: true` binds it to the ROOT/platform settings for SaaS billing.
 * A caller that already resolved the brand may pass it in to avoid a re-read.
 */
async function buildDocument({ brand = {}, settings = {}, customer = null, doc = {}, tenantId = null, platform = false, logoBuffer } = {}) {
  const resolved = await resolveDocumentBrand({ customer, tenantId, platform, brand, settings });
  // Resolve the logo BEFORE creating the PDF so a bad logo can never break
  // generation. The read is bound to the document's own tenant, never to the
  // ambient request context: a tenant without a logo gets text branding only.
  const logo = logoBuffer === undefined
    ? await resolveBrandLogoBuffer(resolved.logoUrl || resolved.brand.logo_url, resolved.tenantId)
    : logoBuffer;

  return new Promise((resolve, reject) => {
    try {
      const pdf = new PDFDocument({ size: "A4", margin: 48, bufferPages: false });
      const chunks = [];
      pdf.on("data", (c) => chunks.push(c));
      pdf.on("end", () => resolve(Buffer.concat(chunks)));
      pdf.on("error", reject);

      const info = {
        ...doc,
        billTo: doc.billTo || defaultBillTo(customer)
      };
      renderBrandedDocument(pdf, { brand: resolved.brand, doc: info, logoBuffer: logo || null });
      pdf.end();
    } catch (err) {
      reject(err);
    }
  });
}

// ---------------------------------------------------------------------------
// Invoice PAID / UNPAID — the SAME billing truth as Customer 360.
// Customer 360 (utils/billingStatus.evaluateCustomerBillingStatus) is purely
// expiry-date based: a future expiration_date is "Paid / Active" (1-3 days
// left is "Expiring Soon", still paid for the current cycle). The stored
// billing_status column is NOT the 360 truth: renewals that extend the
// expiry (admin renew, wallet renew, migration edit) may leave it at the
// default "unpaid", which is exactly how a Paid / Active customer used to
// get an UNPAID invoice. So the invoice is PAID when EITHER:
//   - a qualifying payment transaction covers the current cycle
//     (status paid/processed/completed/success), OR
//   - the customer record is active/paid per Customer 360 (future expiry,
//     not suspended/inactive/expired/disabled).
// Genuinely expired/unpaid customers stay UNPAID.
// ---------------------------------------------------------------------------
const QUALIFYING_PAYMENT_STATUSES = new Set(["paid", "processed", "completed", "success"]);
const BLOCKED_CUSTOMER_STATUSES = new Set(["suspended", "inactive", "expired", "disabled"]);

function resolveInvoicePaymentStatus(customer, payment, now = new Date()) {
  const expiryRaw = customer?.expiration_date || customer?.expiry_date || customer?.paid_until || null;
  const expiry = expiryRaw ? parseDateOnlyInDhaka(expiryRaw) : null;

  if (payment && QUALIFYING_PAYMENT_STATUSES.has(String(payment.status || "").trim().toLowerCase())) {
    const paidAt = payment.created_at ? new Date(payment.created_at) : null;
    if (paidAt && !Number.isNaN(paidAt.getTime())) {
      const cycleDays = Math.max(1, Number(customer?.billing_duration_days || 0) || 31);
      const cycleStart = expiry
        ? new Date(expiry.getTime() - cycleDays * 86400000)
        : new Date(now.getTime() - 35 * 86400000);
      if (paidAt >= cycleStart && paidAt.getTime() <= now.getTime() + 86400000) {
        return { isPaid: true, reason: "payment" };
      }
    } else {
      return { isPaid: true, reason: "payment" };
    }
  }

  const recordStatus = String(customer?.status || "").trim().toLowerCase();
  if (!BLOCKED_CUSTOMER_STATUSES.has(recordStatus)) {
    const billing = evaluateCustomerBillingStatus({ expiration_date: expiryRaw });
    if (billing.status === "paid" || billing.status === "due") {
      return { isPaid: true, reason: "active" };
    }
  }
  return { isPaid: false, reason: "unpaid" };
}

/**
 * Generate a tenant-branded monthly invoice PDF Buffer.
 * `payment` is the latest qualifying payment transaction for the customer
 * (optional): when present and current-cycle, the invoice is PAID and shows
 * the payment method / TrxID / paid date.
 */
function generateInvoicePdfBuffer({ customer, payment = null, brand = {}, settings = {}, vatPercent = 0,
  cycleLabel = "", invoiceNumber = "", invoice = null, tenantId = null, logoBuffer } = {}) {
  const now = new Date();
  const invNo = invoice?.invoice_number || invoiceNumber || `INV-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}-${String(customer?.id || "0").padStart(5, "0")}`;
  const issueDate = fmtDate(now);
  const expiryRaw = customer?.expiration_date || customer?.expiry_date || customer?.paid_until || null;
  const dueDate = expiryRaw ? fmtDate(expiryRaw) : issueDate;
  const { isPaid } = resolveInvoicePaymentStatus(customer, payment, now);

  const baseAmount = invoice ? Number(invoice.subtotal_cents || 0) / 100
    : Math.max(0, Number(customer?.monthly_bill || customer?.package_price || 0));
  const vatPct = invoice ? Number(invoice.tax_rate_bp || 0) / 100
    : Math.min(50, Math.max(0, Number(vatPercent || 0)));
  const vatAmount = invoice ? Number(invoice.vat_cents || 0) / 100
    : Number(((baseAmount * vatPct) / 100).toFixed(2));
  const grandTotal = invoice ? Number(invoice.total_cents || 0) / 100
    : Number((baseAmount + vatAmount).toFixed(2));

  const pkgLabel = customer?.package_name || customer?.profile || "Monthly Broadband Internet Service";
  const periodText = cycleLabel || `${issueDate.slice(0, 7)} Monthly`;

  const payLines = [];
  if (settings.mfs_bkash_number) payLines.push(`bKash: ${settings.mfs_bkash_number}`);
  if (settings.mfs_nagad_number) payLines.push(`Nagad: ${settings.mfs_nagad_number}`);
  if (settings.mfs_rocket_number) payLines.push(`Rocket: ${settings.mfs_rocket_number}`);
  if (settings.mfs_upay_number) payLines.push(`Upay: ${settings.mfs_upay_number}`);
  const refHint = `Reference: ${customer?.username || "Your Account ID"}`;
  let paymentHeading = "Payment Instructions";
  let paymentLines = payLines.length
    ? `${payLines.join("  |  ")}\n${refHint}`
    : `Please pay via office cash desk or online self-care portal.\n${refHint}`;
  if (isPaid) {
    paymentHeading = "Payment Details";
    if (payment && (payment.trx_id || payment.channel)) {
      paymentLines = `Paid via ${channelName(payment.channel)} — TrxID: ${payment.trx_id || "—"}\nPaid Date: ${fmtDate(payment.created_at)}\n${refHint}`;
    } else {
      paymentLines = `Payment received for the current billing cycle.${expiryRaw ? ` Valid until ${fmtDate(expiryRaw)}.` : ""}\n${refHint}`;
    }
  }

  return buildDocument({
    brand, settings, customer, tenantId, logoBuffer,
    doc: {
      title: "INVOICE",
      numberLabel: "Invoice #",
      number: invNo,
      meta: [
        { label: "Issue Date", value: issueDate },
        { label: "Due / Expiry", value: dueDate }
      ],
      status: invoice ? (invoice.status === "paid" ? "PAID" : "UNPAID") : (isPaid ? "PAID" : "UNPAID"),
      items: [{ description: `Broadband Internet — ${pkgLabel}`, cycle: periodText, amount: baseAmount }],
      cycleHeader: "Billing Cycle",
      subtotal: baseAmount,
      vatPct,
      vatAmount,
      grandTotal,
      totalLabel: (invoice ? invoice.status === "paid" : isPaid) ? "Total Paid" : "Total Due",
      balanceDue: invoice ? Math.max(0, grandTotal - Number(invoice.paid_cents || 0) / 100) : (isPaid ? 0 : null),
      paymentHeading,
      paymentLines,
      docWord: "invoice"
    }
  });
}

/**
 * Generate a tenant-branded payment receipt PDF Buffer using the exact same
 * stacked layout as the monthly invoice. `transaction` is a transactions row
 * (trx_id, channel, amount, created_at).
 */
function buildTransactionReceiptPdf({ customer, transaction, brand = {}, settings = {}, receiptNumber = "", tenantId = null, logoBuffer } = {}) {
  const tx = transaction || {};
  const channel = channelName(tx.channel);
  const amount = Math.max(0, Number(tx.amount || 0));
  const paidDate = fmtDate(tx.created_at);
  const cleanTrx = String(tx.trx_id || tx.id || "").replace(/[^a-zA-Z0-9]+/g, "");
  const receiptNo = receiptNumber || `RCP-${paidDate.slice(0, 7).replace("-", "")}-${cleanTrx}`;
  const refHint = `Reference: ${customer?.username || "Your Account ID"}`;

  return buildDocument({
    brand, settings, customer, tenantId, logoBuffer,
    doc: {
      title: "RECEIPT",
      numberLabel: "Receipt #",
      number: receiptNo,
      meta: [
        { label: "Issue Date", value: paidDate },
        { label: "Payment Date", value: paidDate }
      ],
      status: "PAID",
      items: [{ description: `Payment received via ${channel} — TrxID ${tx.trx_id || "—"}`, cycle: paidDate, amount }],
      cycleHeader: "Date",
      subtotal: amount,
      vatPct: 0,
      vatAmount: 0,
      grandTotal: amount,
      totalLabel: "Total Paid",
      paymentHeading: "Payment Details",
      paymentLines: `Paid via ${channel} — TrxID: ${tx.trx_id || "—"}\n${refHint}`,
      docWord: "receipt"
    }
  });
}

module.exports = {
  generateInvoicePdfBuffer,
  buildTransactionReceiptPdf,
  buildDocument,
  resolveDocumentBrand,
  resolveBrandLogoBuffer,
  computeHeaderLayout,
  resolveInvoicePaymentStatus,
  fmtMoney
};

"use strict";

const PDFDocument = require("pdfkit");
const fs = require("fs");
const path = require("path");
const tenantContext = require("./tenantContext");
const { evaluateCustomerBillingStatus, parseDateOnlyInDhaka } = require("../utils/billingStatus");

const LOGO_FETCH_TIMEOUT_MS = 3000;
const LOGO_MAX_BYTES = 2 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Brand logo resolution for the PDF header.
// Accepts the saved brandSettings logo_url in any form the panel can store:
//   - data:image/png|jpeg;base64,...  (uploaded image stored as a data URI)
//   - /api/brand-media/<slot>         (uploaded image stored in PostgreSQL)
//   - http(s)://...                   (remote logo, short timeout, size cap)
//   - a local path under public/ or uploads/ (resolved safely, no traversal)
// SVG / WebP / GIF / corrupt bytes are NOT renderable by pdfkit, so they
// resolve to null and the header falls back to clean text branding.
// This function NEVER throws: any failure returns null and the PDF still
// generates with text branding, so a bad logo can never break an invoice.
// ---------------------------------------------------------------------------
function isPng(buf) {
  return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
}
function isJpeg(buf) {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}
function isSupportedImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) return false;
  if (isPng(buf)) {
    // A real PNG carries a readable IHDR chunk (width/height) right after the
    // 8-byte signature. This rejects SVG/WebP/GIF and truncated PNGs.
    if (buf.length < 24 || buf.toString("ascii", 12, 16) !== "IHDR") return false;
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    return w > 0 && h > 0 && w <= 10000 && h <= 10000;
  }
  return isJpeg(buf);
}

async function resolveBrandLogoBuffer(logoUrl) {
  try {
    const raw = String(logoUrl || "").trim();
    if (!raw) return null;

    // 1. data: URI - only base64 PNG/JPEG; SVG/WebP data URIs fall back.
    if (raw.startsWith("data:")) {
      const m = raw.match(/^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=\s]+)$/i);
      if (!m) return null;
      const buf = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
      return isSupportedImage(buf) ? buf : null;
    }

    // 2. Brand-media URL - bytes live in PostgreSQL (brand_assets, bytea).
    // P2-21: bind the read to the current tenant explicitly instead of
    // relying on ALS rewriting alone.
    const mediaMatch = raw.match(/^\/api\/brand-media\/([a-z0-9_]+)$/i);
    if (mediaMatch) {
      try {
        const db = require("../db");
        const tenantId = tenantContext.getCurrentTenantId();
        const result = await db.query("SELECT mime, data FROM brand_assets WHERE tenant_id=$1 AND slot=$2 LIMIT 1", [tenantId, mediaMatch[1]]);
        const row = (result.rows || [])[0];
        if (!row || !row.data) return null;
        const mime = String(row.mime || "").toLowerCase();
        if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/jpg") return null;
        const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
        return isSupportedImage(buf) ? buf : null;
      } catch (_) { return null; }
    }

    // 3. Remote URL - short timeout, size cap, must be a real PNG/JPEG.
    if (/^https?:\/\//i.test(raw)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), LOGO_FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(raw, { signal: controller.signal, redirect: "follow" });
        if (!res.ok) return null;
        const len = Number(res.headers.get("content-length") || 0);
        if (len > LOGO_MAX_BYTES) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > LOGO_MAX_BYTES) return null;
        return isSupportedImage(buf) ? buf : null;
      } catch (_) { return null; } finally { clearTimeout(timer); }
    }

    // 4. Local path - only inside public/ or uploads/ (no traversal, no
    // absolute paths outside the repo). URL-style /uploads/x.png maps to
    // public/uploads/x.png; repo-relative uploads/x.png maps to uploads/x.png.
    const repoRoot = path.join(__dirname, "..");
    const allowedBases = [path.join(repoRoot, "public"), path.join(repoRoot, "uploads")];
    const clean = raw.replace(/^\/+/, "");
    for (const candidate of [path.join(repoRoot, "public", clean), path.join(repoRoot, clean)]) {
      const resolved = path.resolve(candidate);
      const inside = allowedBases.some((base) => resolved === base || resolved.startsWith(base + path.sep));
      if (!inside) continue;
      try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile() || stat.size > LOGO_MAX_BYTES) continue;
        const buf = fs.readFileSync(resolved);
        return isSupportedImage(buf) ? buf : null;
      } catch (_) { /* not in this dir; try the next candidate */ }
    }
    return null;
  } catch (_) { return null; }
}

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

// ---------------------------------------------------------------------------
// Shared layout — ONE design for the Monthly Invoice and the Transaction
// Receipt. Same positions, typography, colors and branding; only the
// document data (title, lines, totals, payment block) differs.
// ---------------------------------------------------------------------------

function fitFontSize(doc, text, maxWidth, startSize, minSize) {
  let size = startSize;
  doc.font("Helvetica-Bold").fontSize(size);
  while (size > minSize && doc.widthOfString(text) > maxWidth) { size -= 1; doc.fontSize(size); }
  return size;
}

function renderHeader(doc, { companyName, officeAddress, supportPhone, btrcLicense, vatRegistration, title, docNoLabel, docNo, issueDate, dueLabel, dueDate, status, logoBuffer }) {
  // Draw the logo first; if pdfkit rejects the bytes, the text layout falls
  // back to the no-logo positions and the PDF still generates.
  let hasLogo = false;
  if (logoBuffer) {
    try { doc.image(logoBuffer, 48, 44, { fit: [100, 40], align: "left", valign: "top" }); hasLogo = true; }
    catch (_) { hasLogo = false; }
  }
  const textX = hasLogo ? 160 : 48;
  const textMaxWidth = hasLogo ? 190 : 300;
  const nameSize = fitFontSize(doc, companyName, textMaxWidth, 20, 13);
  doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(nameSize).text(companyName, textX, 48, { width: textMaxWidth, ellipsis: true });
  doc.fillColor("#475569").font("Helvetica").fontSize(9.5);
  let y = 74;
  if (officeAddress) { doc.text(officeAddress, textX, y, { width: textMaxWidth, ellipsis: true }); y += 13; }
  if (supportPhone) { doc.text("Helpline: " + supportPhone, textX, y); y += 13; }
  if (btrcLicense) { doc.text("BTRC License: " + btrcLicense, textX, y); y += 13; }
  if (vatRegistration) { doc.text("VAT Reg: " + vatRegistration, textX, y); y += 13; }

  doc.fillColor("#1d4ed8").font("Helvetica-Bold").fontSize(22).text(title, 360, 48, { align: "right", width: 187 });
  doc.fillColor("#334155").font("Helvetica").fontSize(10)
    .text(`${docNoLabel} ${docNo}`, 360, 76, { align: "right", width: 187 })
    .text(`Issue Date: ${issueDate}`, 360, 90, { align: "right", width: 187 })
    .text(`${dueLabel} ${dueDate}`, 360, 104, { align: "right", width: 187 });

  const isPaid = status === "PAID";
  const pillColor = isPaid ? "#15803d" : "#b91c1c";
  const pillBg = isPaid ? "#dcfce7" : "#fee2e2";
  doc.roundedRect(467, 120, 80, 20, 4).fill(pillBg);
  doc.fillColor(pillColor).font("Helvetica-Bold").fontSize(10).text(status, 467, 125, { align: "center", width: 80 });

  const topDividerY = Math.max(y + 12, 152);
  doc.moveTo(48, topDividerY).lineTo(547, topDividerY).strokeColor("#cbd5e1").lineWidth(1).stroke();
  return topDividerY;
}

function renderBillTo(doc, customer, startY) {
  let billY = startY + 16;
  doc.fillColor("#64748b").font("Helvetica-Bold").fontSize(9).text("BILL TO", 48, billY);
  billY += 14;
  doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(12).text(String(customer?.full_name || customer?.username || "Subscriber"), 48, billY);
  billY += 16;
  doc.fillColor("#334155").font("Helvetica").fontSize(10);
  doc.text(`Account ID / PPPoE: ${customer?.username || "—"}`, 48, billY); billY += 14;
  if (customer?.phone) { doc.text(`Phone: ${customer.phone}`, 48, billY); billY += 14; }
  if (customer?.email) { doc.text(`Email: ${customer.email}`, 48, billY); billY += 14; }
  if (customer?.address) { doc.text(`Address: ${customer.address}`, 48, billY, { width: 320 }); billY += 16; }
  return billY;
}

function renderItemsTable(doc, { items, cycleHeader, subtotal, vatPct, vatAmount, grandTotal, totalLabel, balanceDue }, startY) {
  let tableY = Math.max(startY + 18, 275);
  doc.rect(48, tableY, 499, 24).fill("#f1f5f9");
  doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(10)
    .text("Description", 56, tableY + 7, { width: 290 })
    .text(cycleHeader, 350, tableY + 7, { width: 90 })
    .text("Amount", 445, tableY + 7, { align: "right", width: 94 });

  tableY += 32;
  for (const item of items) {
    doc.fillColor("#0f172a").font("Helvetica").fontSize(10)
      .text(item.description, 56, tableY, { width: 290 })
      .text(item.cycle, 350, tableY, { width: 90 })
      .text(fmtMoney(item.amount), 445, tableY, { align: "right", width: 94 });
    tableY += 26;
  }
  doc.moveTo(48, tableY).lineTo(547, tableY).strokeColor("#e2e8f0").lineWidth(1).stroke();

  tableY += 14;
  doc.fillColor("#475569").font("Helvetica").fontSize(10)
    .text("Subtotal", 340, tableY, { width: 100 })
    .text(fmtMoney(subtotal), 445, tableY, { align: "right", width: 94 });
  if (vatPct > 0) {
    tableY += 16;
    doc.text(`VAT / Tax (${vatPct}%)`, 340, tableY, { width: 100 })
      .text(fmtMoney(vatAmount), 445, tableY, { align: "right", width: 94 });
  }
  tableY += 20;
  doc.rect(330, tableY - 4, 217, 26).fill("#f8fafc");
  doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(11)
    .text(totalLabel, 340, tableY + 3, { width: 100 })
    .text(fmtMoney(grandTotal), 445, tableY + 3, { align: "right", width: 94 });
  if (balanceDue != null) {
    tableY += 26;
    doc.fillColor("#15803d").font("Helvetica-Bold").fontSize(11)
      .text("Balance Due", 340, tableY + 3, { width: 100 })
      .text(fmtMoney(balanceDue), 445, tableY + 3, { align: "right", width: 94 });
  }
  return tableY;
}

function renderPaymentBlock(doc, { heading, lines }, startY) {
  const payY = startY + 50;
  doc.moveTo(48, payY).lineTo(547, payY).strokeColor("#e2e8f0").lineWidth(1).stroke();
  doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(10).text(heading, 48, payY + 12);
  doc.fillColor("#475569").font("Helvetica").fontSize(9.5);
  doc.text(lines, 48, payY + 28, { width: 499 });
  return payY;
}

function renderFooter(doc, companyName, docWord) {
  doc.fillColor("#94a3b8").fontSize(8.5).text(`Thank you for choosing ${companyName}. This is a computer-generated ${docWord}.`, 48, 760, { align: "center", width: 499 });
}

async function buildDocument({ brand = {}, settings = {}, customer, doc }) {
  // Resolve the brand logo BEFORE creating the PDF so a bad logo can never
  // break generation: resolveBrandLogoBuffer never throws and returns null
  // for SVG/WebP/missing/remote-unreachable logos (text branding fallback).
  const logoUrl = String(brand.logo_url || settings.logo_url || "").trim();
  const logoBuffer = await resolveBrandLogoBuffer(logoUrl);
  return new Promise((resolve, reject) => {
    try {
      const pdf = new PDFDocument({ size: "A4", margin: 48 });
      const chunks = [];
      pdf.on("data", (c) => chunks.push(c));
      pdf.on("end", () => resolve(Buffer.concat(chunks)));
      pdf.on("error", reject);

      const companyName = String(brand.company_name || settings.company_name || "").trim();
      const officeAddress = String(brand.office_address || settings.office_address || "").trim();
      const supportPhone = String(brand.support_phone || settings.support_phone || "").trim();
      const btrcLicense = String(brand.btrc_license_number || settings.btrc_license_number || "").trim();
      const vatRegistration = String(brand.vat_registration_number || settings.vat_registration_number || "").trim();

      const topDividerY = renderHeader(pdf, {
        companyName, officeAddress, supportPhone, btrcLicense, vatRegistration,
        title: doc.title, docNoLabel: doc.docNoLabel, docNo: doc.docNo,
        issueDate: doc.issueDate, dueLabel: doc.dueLabel, dueDate: doc.dueDate,
        status: doc.status, logoBuffer
      });
      const billY = renderBillTo(pdf, customer, topDividerY);
      const tableY = renderItemsTable(pdf, {
        items: doc.items, cycleHeader: doc.cycleHeader,
        subtotal: doc.subtotal, vatPct: doc.vatPct, vatAmount: doc.vatAmount,
        grandTotal: doc.grandTotal, totalLabel: doc.totalLabel, balanceDue: doc.balanceDue
      }, billY);
      renderPaymentBlock(pdf, { heading: doc.paymentHeading, lines: doc.paymentLines }, tableY);
      renderFooter(pdf, companyName, doc.docWord);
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

  // Qualifying payment for the current cycle.
  if (payment && QUALIFYING_PAYMENT_STATUSES.has(String(payment.status || "").trim().toLowerCase())) {
    const paidAt = payment.created_at ? new Date(payment.created_at) : null;
    if (paidAt && !Number.isNaN(paidAt.getTime())) {
      const cycleDays = Math.max(1, Number(customer?.billing_duration_days || 0) || 31);
      // Current cycle starts one cycle before the expiry date; with no
      // expiry on record, a payment inside the last cycle window counts.
      const cycleStart = expiry
        ? new Date(expiry.getTime() - cycleDays * 86400000)
        : new Date(now.getTime() - 35 * 86400000);
      if (paidAt >= cycleStart && paidAt.getTime() <= now.getTime() + 86400000) {
        return { isPaid: true, reason: "payment" };
      }
    } else {
      // No usable payment date: a qualifying status alone still counts.
      return { isPaid: true, reason: "payment" };
    }
  }

  // Customer record active/paid — the exact Customer 360 evaluation.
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
 * Generates a branded FAZ NETWORK monthly PDF invoice Buffer using pdfkit.
 * `payment` is the latest qualifying payment transaction for the customer
 * (optional): when present and current-cycle, the invoice is PAID and shows
 * the payment method / TrxID / paid date.
 */
function generateInvoicePdfBuffer({ customer, payment = null, brand = {}, settings = {}, vatPercent = 0, cycleLabel = "", invoiceNumber = "", invoice = null } = {}) {
  const now = new Date();
  const invNo = invoice?.invoice_number || invoiceNumber || `INV-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}-${String(customer?.id || "0").padStart(5, "0")}`;
  const issueDate = fmtDate(now);
  const expiryRaw = customer?.expiration_date || customer?.expiry_date || customer?.paid_until || null;
  const dueDate = expiryRaw ? fmtDate(expiryRaw) : issueDate;
  const { isPaid } = resolveInvoicePaymentStatus(customer, payment, now);

  // Stored invoice wins: totals always match charged amount + configured
  // VAT. vatPercent is legacy-only (no stored invoice, e.g. old links).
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
    brand, settings, customer,
    doc: {
      title: "INVOICE",
      docNoLabel: "Invoice #:",
      docNo: invNo,
      issueDate,
      dueLabel: "Due / Expiry:",
      dueDate,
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
 * Generates a branded FAZ NETWORK payment receipt PDF Buffer using the exact
 * same layout, typography, colors and branding as the monthly invoice.
 * `transaction` is a transactions row (trx_id, channel, amount, created_at).
 */
function buildTransactionReceiptPdf({ customer, transaction, brand = {}, settings = {}, receiptNumber = "" } = {}) {
  const tx = transaction || {};
  const channel = channelName(tx.channel);
  const amount = Math.max(0, Number(tx.amount || 0));
  const paidDate = fmtDate(tx.created_at);
  const cleanTrx = String(tx.trx_id || tx.id || "").replace(/[^a-zA-Z0-9]+/g, "");
  const receiptNo = receiptNumber || `RCP-${paidDate.slice(0, 7).replace("-", "")}-${cleanTrx}`;
  const refHint = `Reference: ${customer?.username || "Your Account ID"}`;

  return buildDocument({
    brand, settings, customer,
    doc: {
      title: "RECEIPT",
      docNoLabel: "Receipt #:",
      docNo: receiptNo,
      issueDate: paidDate,
      dueLabel: "Payment Date:",
      dueDate: paidDate,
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

module.exports = { generateInvoicePdfBuffer, buildTransactionReceiptPdf, resolveBrandLogoBuffer, resolveInvoicePaymentStatus };

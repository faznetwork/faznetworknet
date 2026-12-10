"use strict";

const PDFDocument = require("pdfkit");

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

function renderHeader(doc, { companyName, officeAddress, supportPhone, btrcLicense, title, docNoLabel, docNo, issueDate, dueLabel, dueDate, status }) {
  doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(20).text(companyName, 48, 48);
  doc.fillColor("#475569").font("Helvetica").fontSize(9.5);
  let y = 74;
  if (officeAddress) { doc.text(officeAddress, 48, y); y += 13; }
  if (supportPhone) { doc.text("Helpline: " + supportPhone, 48, y); y += 13; }
  if (btrcLicense) { doc.text("BTRC License: " + btrcLicense, 48, y); y += 13; }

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

function renderItemsTable(doc, { items, cycleHeader, subtotal, vatPct, vatAmount, grandTotal, totalLabel }, startY) {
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

function buildDocument({ brand = {}, settings = {}, customer, doc }) {
  return new Promise((resolve, reject) => {
    try {
      const pdf = new PDFDocument({ size: "A4", margin: 48 });
      const chunks = [];
      pdf.on("data", (c) => chunks.push(c));
      pdf.on("end", () => resolve(Buffer.concat(chunks)));
      pdf.on("error", reject);

      const companyName = String(brand.company_name || settings.company_name || "FAZ NETWORK").trim();
      const officeAddress = String(brand.office_address || settings.office_address || "").trim();
      const supportPhone = String(brand.support_phone || settings.support_phone || "").trim();
      const btrcLicense = String(brand.btrc_license_number || settings.btrc_license_number || "").trim();

      const topDividerY = renderHeader(pdf, {
        companyName, officeAddress, supportPhone, btrcLicense,
        title: doc.title, docNoLabel: doc.docNoLabel, docNo: doc.docNo,
        issueDate: doc.issueDate, dueLabel: doc.dueLabel, dueDate: doc.dueDate,
        status: doc.status
      });
      const billY = renderBillTo(pdf, customer, topDividerY);
      const tableY = renderItemsTable(pdf, {
        items: doc.items, cycleHeader: doc.cycleHeader,
        subtotal: doc.subtotal, vatPct: doc.vatPct, vatAmount: doc.vatAmount,
        grandTotal: doc.grandTotal, totalLabel: doc.totalLabel
      }, billY);
      renderPaymentBlock(pdf, { heading: doc.paymentHeading, lines: doc.paymentLines }, tableY);
      renderFooter(pdf, companyName, doc.docWord);
      pdf.end();
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Generates a branded FAZ NETWORK monthly PDF invoice Buffer using pdfkit.
 */
function generateInvoicePdfBuffer({ customer, brand = {}, settings = {}, vatPercent = 0, cycleLabel = "", invoiceNumber = "" } = {}) {
  const now = new Date();
  const invNo = invoiceNumber || `INV-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}-${String(customer?.id || "0").padStart(5, "0")}`;
  const issueDate = fmtDate(now);
  const dueDate = customer?.expiration_date ? fmtDate(customer.expiration_date) : issueDate;
  const isPaid = String(customer?.billing_status || "").toLowerCase() === "paid" &&
    (!customer?.expiration_date || new Date(customer.expiration_date) >= new Date(new Date().toISOString().slice(0, 10)));

  const baseAmount = Math.max(0, Number(customer?.monthly_bill || customer?.package_price || 0));
  const vatPct = Math.min(50, Math.max(0, Number(vatPercent || 0)));
  const vatAmount = Number(((baseAmount * vatPct) / 100).toFixed(2));
  const grandTotal = Number((baseAmount + vatAmount).toFixed(2));

  const pkgLabel = customer?.package_name || customer?.profile || "Monthly Broadband Internet Service";
  const periodText = cycleLabel || `${issueDate.slice(0, 7)} Monthly`;

  const payLines = [];
  if (settings.mfs_bkash_number) payLines.push(`bKash: ${settings.mfs_bkash_number}`);
  if (settings.mfs_nagad_number) payLines.push(`Nagad: ${settings.mfs_nagad_number}`);
  if (settings.mfs_rocket_number) payLines.push(`Rocket: ${settings.mfs_rocket_number}`);
  if (settings.mfs_upay_number) payLines.push(`Upay: ${settings.mfs_upay_number}`);
  const refHint = `Reference: ${customer?.username || "Your Account ID"}`;
  const paymentLines = payLines.length
    ? `${payLines.join("  |  ")}\n${refHint}`
    : `Please pay via office cash desk or online self-care portal.\n${refHint}`;

  return buildDocument({
    brand, settings, customer,
    doc: {
      title: "INVOICE",
      docNoLabel: "Invoice #:",
      docNo: invNo,
      issueDate,
      dueLabel: "Due / Expiry:",
      dueDate,
      status: isPaid ? "PAID" : "UNPAID",
      items: [{ description: `Broadband Internet — ${pkgLabel}`, cycle: periodText, amount: baseAmount }],
      cycleHeader: "Billing Cycle",
      subtotal: baseAmount,
      vatPct,
      vatAmount,
      grandTotal,
      totalLabel: isPaid ? "Total Paid" : "Total Due",
      paymentHeading: "Payment Instructions",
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

module.exports = { generateInvoicePdfBuffer, buildTransactionReceiptPdf };

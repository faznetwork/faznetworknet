"use strict";

// Non-blocking PDF delivery for recharge / payment / expiry notifications.
// Nothing here ever throws and nothing awaits a network call on the payment
// path: the signed links are built synchronously (env + request origin only)
// and the PDF email is fired in the background, so a PDF or mail failure can
// never roll back or delay the payment / recharge itself.
//
// WhatsApp and SMS are text-only (no document/media support in the gateway),
// so those channels get the signed public PDF link appended to the message.
// Email gets the PDF attached directly via emailService.sendEmail (the
// Resend path forwards attachments; the dispatcher outbox chain has no
// attachment support, so this bypasses it).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validEmail(v) {
  return EMAIL_RE.test(String(v || "").trim());
}

// Build the signed PDF + Self-Care links synchronously. Returns
// { pdfLink, selfCareLink } (empty strings when no secret / base URL).
function prepareInvoicePdfLinks({ customer, transaction, req } = {}) {
  const out = { pdfLink: "", selfCareLink: "" };
  try {
    if (!customer || !customer.id) return out;
    const publicInvoiceLink = require("./publicInvoiceLink");
    out.pdfLink = publicInvoiceLink.buildInvoicePdfLinkSync({
      req,
      customerId: customer.id,
      txId: transaction && transaction.trx_id ? String(transaction.trx_id) : ""
    });
    out.selfCareLink = publicInvoiceLink.buildSelfCareLinkSync({ req });
  } catch (_) {
    // Links are best-effort; a missing link must not block the payment.
  }
  return out;
}

// Generate the PDF (invoice, or receipt when a transaction is given) and
// email it to the customer. Never throws; resolves { emailSent }.
async function emailInvoicePdf({ customer, transaction, event = "invoice_pdf" } = {}) {
  const out = { emailSent: false };
  try {
    if (!customer || !validEmail(customer.email)) return out;
    // A partial customer object (e.g. the Customer 360 payload) lacks the
    // billing columns the PDF renders (monthly_bill, full_name, ...). Load
    // the full panel row in this background task so the PDF is exact.
    if (customer.monthly_bill == null && customer.username) {
      try {
        const { loadCustomerForInvoice } = require("./customerController");
        const loaded = await loadCustomerForInvoice(customer.username);
        if (loaded) customer = loaded;
      } catch (_) { /* fall through with the partial row */ }
    }
    const appSettings = require("./appSettings");
    const invoicePdfService = require("./invoicePdfService");
    const [brand, settings] = await Promise.all([
      appSettings.getBrandSettings().catch(() => ({})),
      appSettings.getAllSettings().catch(() => ({}))
    ]);
    const isReceipt = !!(transaction && transaction.trx_id);
    const pdfBuffer = isReceipt
      ? await invoicePdfService.buildTransactionReceiptPdf({ customer, transaction, brand, settings })
      : await invoicePdfService.generateInvoicePdfBuffer({ customer, brand, settings });
    const stamp = new Date().toISOString().slice(0, 7);
    const filename = isReceipt
      ? `FAZ-Receipt-${String(transaction.trx_id).replace(/[^a-zA-Z0-9._-]+/g, "_")}.pdf`
      : `FAZ-Invoice-${String(customer.username || customer.id).replace(/[^a-zA-Z0-9._-]+/g, "_")}-${stamp}.pdf`;
    const company = brand.company_name || "FAZ NETWORK";
    const subject = isReceipt
      ? `${company} Payment Receipt — ${transaction.trx_id}`
      : `${company} Monthly Internet Invoice (${stamp}) — ${customer.full_name || customer.username}`;
    const text = isReceipt
      ? `Dear ${customer.full_name || customer.username},\n\nThank you for your payment of BDT ${Number(transaction.amount || 0).toFixed(2)} via ${transaction.channel || "payment"} (TrxID ${transaction.trx_id}). Your receipt is attached.\n\n${company}`
      : `Dear ${customer.full_name || customer.username},\n\nPlease find attached your monthly broadband invoice from ${company}.\nAccount: ${customer.username}\n\nThank you,\n${company}`;
    const emailService = require("./emailService");
    const sendRes = await emailService.sendEmail({
      to: String(customer.email).trim(),
      subject,
      text,
      event,
      attachments: [{ filename, content: pdfBuffer }]
    });
    out.emailSent = !!(sendRes && sendRes.success !== false);
  } catch (_) {
    // Email failure must not block the payment.
  }
  return out;
}

// Full delivery in one call: returns the links synchronously AND fires the
// PDF email in the background. Callers append pdfLinkSuffix() to their
// WhatsApp / SMS message text.
function sendInvoicePdfNotification({ customer, transaction, event, req } = {}) {
  const links = prepareInvoicePdfLinks({ customer, transaction, req });
  emailInvoicePdf({ customer, transaction, event }).catch(() => {});
  return links;
}

// One clean suffix to append to a WhatsApp / SMS message when links exist.
function pdfLinkSuffix({ pdfLink, selfCareLink } = {}) {
  const parts = [];
  if (pdfLink) parts.push(`Download PDF: ${pdfLink}`);
  if (selfCareLink) parts.push(`Self-Care: ${selfCareLink}`);
  return parts.length ? "\n" + parts.join("\n") : "";
}

module.exports = {
  validEmail,
  prepareInvoicePdfLinks,
  emailInvoicePdf,
  sendInvoicePdfNotification,
  pdfLinkSuffix
};

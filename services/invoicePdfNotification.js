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
const {brandFilePrefix}=require("./tenantBrand");

function validEmail(v) {
  return EMAIL_RE.test(String(v || "").trim());
}

// Build the signed PDF + Self-Care links. Async: the base URL comes from
// the CUSTOMER's tenant (tenant_settings.public_base_url, else the tenant's
// own subdomain) — never the global env var, and never "" for a tenant just
// because the caller has no request (billing cron / PGW). Runs inside the
// customer's tenant context so every settings read is that tenant's.
function invoiceTenant({tenantId,customer,req}) {
  const context = require("./tenantContext");
  const store = context.getTenantStore();
  if (store?.unscoped) return null;
  const ids = [tenantId,customer?.tenant_id,req?.tenantId,req?.tenant?.id,store?.tenantId]
    .filter(value => value != null).map(context.parseValidTenantId);
  return ids[0] && ids.every(value => value === ids[0]) ? ids[0] : null;
}

async function prepareInvoicePdfLinks({ customer, transaction, req, tenantId } = {}) {
  const out = { pdfLink: "", selfCareLink: "" };
  try {
    if (!customer || !customer.id) return out;
    const tenantContext = require("./tenantContext");
    const publicInvoiceLink = require("./publicInvoiceLink");
    const tid = invoiceTenant({tenantId,customer,req});
    if (!tid) return out;
    const txId = transaction && transaction.trx_id ? String(transaction.trx_id) : "";
    const build = async () => ({
      pdfLink: await publicInvoiceLink.buildInvoicePdfLink({
        req, customerId: customer.id, txId, tenantId: tid
      }),
      selfCareLink: await publicInvoiceLink.buildSelfCareLink({ req })
    });
    const built = await tenantContext.runWithTenant(tid, build);
    out.pdfLink = built.pdfLink;
    out.selfCareLink = built.selfCareLink;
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
        const { loadCustomerForInvoice } = require("../controllers/customerController");
        const loaded = await loadCustomerForInvoice(customer.username, customer.tenant_id, { byUsername: true });
        if (loaded) customer = loaded;
      } catch (_) { /* fall through with the partial row */ }
    }
    const pdfBranding = require("./pdfBranding");
    const invoicePdfService = require("./invoicePdfService");
    // Background email jobs have no request/ALS tenant: bind every read to
    // customer.tenant_id so a tenant's receipt is never branded with the
    // platform (or another workspace's) identity.
    const { brand, settings, tenantId: docTenantId } = await pdfBranding.resolveDocumentBrand({ customer });
    const isReceipt = !!(transaction && transaction.trx_id);
    let payment = null;
    if (!isReceipt && customer.username) {
      try {
        const { loadLatestQualifyingPayment } = require("../controllers/customerController");
        payment = await loadLatestQualifyingPayment(customer.username, docTenantId);
      } catch (_) { payment = null; }
    }
    const pdfBuffer = isReceipt
      ? await invoicePdfService.buildTransactionReceiptPdf({ customer, transaction, brand, settings, tenantId: docTenantId })
      : await invoicePdfService.generateInvoicePdfBuffer({ customer, payment, brand, settings, tenantId: docTenantId });
    const stamp = new Date().toISOString().slice(0, 7);
    const filename = isReceipt
      ? `${brandFilePrefix(brand, docTenantId)}-Receipt-${String(transaction.trx_id).replace(/[^a-zA-Z0-9._-]+/g, "_")}.pdf`
      : `${brandFilePrefix(brand, docTenantId)}-Invoice-${String(customer.username || customer.id).replace(/[^a-zA-Z0-9._-]+/g, "_")}-${stamp}.pdf`;
    const company = String(brand.company_name || "").trim();
    const subject = isReceipt
      ? `${company ? company + " " : ""}Payment Receipt — ${transaction.trx_id}`
      : `${company ? company + " " : ""}Monthly Internet Invoice (${stamp}) — ${customer.full_name || customer.username}`;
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

// Full delivery in one call: returns the links AND fires the
// PDF email in the background. Callers append pdfLinkSuffix() to their
// WhatsApp / SMS message text. Async: the links resolve against the
// customer's tenant, so callers must await it before composing the message.
async function sendInvoicePdfNotification({ customer, transaction, event, req, tenantId } = {}) {
  const tid = invoiceTenant({tenantId,customer,req});
  if (!tid || !customer) return {pdfLink:"",selfCareLink:""};
  const links = await prepareInvoicePdfLinks({ customer, transaction, req, tenantId:tid });
  require("./tenantContext").runWithTenant(tid, () =>
    emailInvoicePdf({ customer:{...customer,tenant_id:tid}, transaction, event })).catch(() => {});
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

"use strict";

const {brandFilePrefix}=require("../services/tenantBrand");

// Public (no-login) PDF download via an HMAC-signed, expiring token.
// The token binds one customer id (+ optional trx id), the tenant, and an
// expiry; it is verified with timingSafeEqual, so a customer cannot
// enumerate another customer's invoice by guessing an id or a token. A
// token minted for one tenant is rejected on every other tenant's host.
async function downloadPublicInvoicePdf(req, res) {
  try {
    const publicInvoiceLink = require("../services/publicInvoiceLink");
    const rawToken = String(req.params[0] || req.params.token || "").replace(/\.pdf$/i, "");
    const verified = publicInvoiceLink.verifyInvoicePdfToken(rawToken);
    if (!verified) {
      return res.status(403).json({ success: false, message: "This invoice link is invalid or has expired." });
    }
    const requestTenantId = Number(req.tenantId || 1);
    // A token without a tenant field is a pre-fix (legacy) token: it was
    // minted for the root tenant, so it is only valid there. Any token
    // carrying a tenant is valid on that tenant's host and no other.
    const tokenTenantId = verified.tenantId == null ? 1 : Number(verified.tenantId);
    if (tokenTenantId !== requestTenantId) {
      return res.status(403).json({ success: false, message: "This invoice link is invalid or has expired." });
    }
    const { loadCustomerForInvoice, loadTransactionReceipt, loadLatestQualifyingPayment } = require("./customerController");
    const customer = await loadCustomerForInvoice(verified.customerId, tokenTenantId);
    if (!customer) return res.status(404).json({ success: false, message: "Customer not found." });
    const appSettings = require("../services/appSettings");
    const invoicePdfService = require("../services/invoicePdfService");
    const [brand, settings] = await Promise.all([
      appSettings.getBrandSettings().catch(() => ({})),
      appSettings.getAllSettings().catch(() => ({}))
    ]);
    let pdfBuffer;
    let filename;
    if (verified.txId) {
      const tx = await loadTransactionReceipt(customer.username, verified.txId, tokenTenantId);
      if (!tx) return res.status(404).json({ success: false, message: "Receipt not found." });
      pdfBuffer = await invoicePdfService.buildTransactionReceiptPdf({ customer, transaction: tx, brand, settings });
      const safeTx = String(tx.trx_id || tx.id).replace(/[^a-zA-Z0-9._-]+/g, "_");
      filename = `${brandFilePrefix(brand)}-Receipt-${safeTx}.pdf`;
    } else {
      const payment = await loadLatestQualifyingPayment(customer.username, tokenTenantId);
      pdfBuffer = await invoicePdfService.generateInvoicePdfBuffer({ customer, payment, brand, settings });
      const safeUser = String(customer.username || customer.id).replace(/[^a-zA-Z0-9._-]+/g, "_");
      const stamp = new Date().toISOString().slice(0, 7);
      filename = `${brandFilePrefix(brand)}-Invoice-${safeUser}-${stamp}.pdf`;
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-store");
    return res.send(pdfBuffer);
  } catch (err) {
    console.error("[Public Invoice PDF]", err?.message || err);
    return res.status(500).json({ success: false, message: "Unable to generate PDF." });
  }
}

module.exports = { downloadPublicInvoicePdf };

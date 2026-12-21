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
    const tenants = require("../services/tenantContext");
    const store = tenants.getTenantStore();
    const hostTenant = tenants.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? store?.tenantId);
    // Only legacy links on a verified root host may omit the tenant claim.
    const tokenTenantId = verified.tenantId == null && hostTenant === 1 ? hostTenant : tenants.parseValidTenantId(verified.tenantId);
    if (!hostTenant || store?.unscoped || (store && tenants.requireTenantId() !== hostTenant) || tokenTenantId !== hostTenant) {
      return res.status(403).json({ success: false, message: "This invoice link is invalid or has expired." });
    }
    return await tenants.runWithTenant(hostTenant, async () => {
      const { loadCustomerForInvoice, loadTransactionReceipt, loadLatestQualifyingPayment } = require("./customerController");
      const customer = await loadCustomerForInvoice(verified.customerId, tokenTenantId);
      if (!customer) return res.status(404).json({ success: false, message: "Customer not found." });
      const pdfBranding = require("../services/pdfBranding");
      const invoicePdfService = require("../services/invoicePdfService");
      // The signed token binds the tenant, and the customer row is loaded for
      // exactly that tenant: branding must come from the same tenant's settings.
      const { brand, settings, tenantId: docTenantId } = await pdfBranding.resolveDocumentBrand({ customer, tenantId: tokenTenantId });
      let pdfBuffer;
      let filename;
      if (verified.txId) {
        const tx = await loadTransactionReceipt(customer.username, verified.txId, tokenTenantId);
        if (!tx) return res.status(404).json({ success: false, message: "Receipt not found." });
        pdfBuffer = await invoicePdfService.buildTransactionReceiptPdf({ customer, transaction: tx, brand, settings, tenantId: docTenantId });
        const safeTx = String(tx.trx_id || tx.id).replace(/[^a-zA-Z0-9._-]+/g, "_");
        filename = `${brandFilePrefix(brand, docTenantId)}-Receipt-${safeTx}.pdf`;
      } else {
        const payment = await loadLatestQualifyingPayment(customer.username, tokenTenantId);
        pdfBuffer = await invoicePdfService.generateInvoicePdfBuffer({ customer, payment, brand, settings, tenantId: docTenantId });
        const safeUser = String(customer.username || customer.id).replace(/[^a-zA-Z0-9._-]+/g, "_");
        const stamp = new Date().toISOString().slice(0, 7);
        filename = `${brandFilePrefix(brand, docTenantId)}-Invoice-${safeUser}-${stamp}.pdf`;
      }
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Cache-Control", "no-store");
      return res.send(pdfBuffer);
    });
  } catch (err) {
    console.error("[Public Invoice PDF]", err?.message || err);
    return res.status(500).json({ success: false, message: "Unable to generate PDF." });
  }
}

module.exports = { downloadPublicInvoicePdf };

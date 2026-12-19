"use strict";

// PR3: tenant-facing Billing & Plan + root SaaS overview.
// Checkout always uses the ROOT tenant's PGW/MFS configuration (the platform
// collects), never the tenant's own gateway settings.

const db = require("../db");
const tenantContext = require("../services/tenantContext");
const appSettings = require("../services/appSettings");
const pgw = require("../services/pgw");
const billing = require("../services/saasBillingService");
const saasTenantService = require("../services/saasTenantService");

function fail(res, err, fallback) {
  return res.status(err?.statusCode || 500).json({
    success: false,
    code: err?.code || "SAAS_BILLING_FAILED",
    message: err?.statusCode ? err.message : fallback
  });
}

async function rootSettings() {
  return tenantContext.runWithTenant(1, () => appSettings.getAllSettings());
}

function requireBillingTenantId(req) {
  const id = Number(req?.tenantId || req?.tenant?.id || req?.session?.tenantId || tenantContext.getCurrentTenantId());
  if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error("tenant_id is required."), { statusCode: 400 });
  return id;
}

async function billingMe(req, res) {
  try {
    const tenantId = requireBillingTenantId(req);
    const isRoot = tenantId === 1;
    if (isRoot && String(req.session?.role || "").trim().toLowerCase() !== "super_admin") {
      return res.status(403).json({
        success: false,
        code: "ROOT_SUPER_ADMIN_ONLY",
        message: "Platform-wide SaaS billing overview is restricted to SuperAdmin."
      });
    }
    const [workspace, plansRes, invoices, settings] = await Promise.all([
      saasTenantService.getTenantWorkspaceStatus(tenantId),
      tenantContext.runUnscoped(() =>
        db.query("SELECT id, slug, name, name_bn, min_customers, max_customers, max_routers, monthly_price, validity_days, is_trial, is_custom, features_json FROM saas_plans WHERE is_active = TRUE AND is_trial = FALSE ORDER BY sort_order ASC, id ASC")
      ),
      isRoot ? Promise.resolve([]) : billing.listInvoices(tenantId),
      rootSettings()
    ]);
    const publicCfg = pgw.getPublicPgwConfig(settings);
    const tenantRes = await tenantContext.runUnscoped(() =>
      db.query("SELECT slug, owner_email, owner_phone, plan_id, monthly_fee, expires_at, status FROM tenants WHERE id = $1 LIMIT 1", [tenantId])
    );
    const tenant = tenantRes.rows?.[0] || {};
    const overview = isRoot ? await billing.getBillingOverview() : null;
    return res.set("Cache-Control", "no-store").json({
      success: true,
      isRoot,
      workspace,
      tenant: { slug: tenant.slug, planId: tenant.plan_id, monthlyFee: Number(tenant.monthly_fee || 0), expiresAt: tenant.expires_at, status: tenant.status },
      plans: plansRes.rows || [],
      invoices,
      checkout: {
        pgwEnabled: publicCfg.pgw_enabled,
        provider: publicCfg.pgw_active_provider,
        providerLabel: publicCfg.pgw_provider_label,
        mfsReference: tenant.slug || "",
        mfsNumbers: {
          bkash: String(settings.mfs_bkash_number || ""),
          nagad: String(settings.mfs_nagad_number || ""),
          rocket: String(settings.mfs_rocket_number || ""),
          upay: String(settings.mfs_upay_number || "")
        }
      },
      overview
    });
  } catch (err) {
    console.error("[SaaS Billing] me failed:", err?.message || err);
    return fail(res, err, "Could not load billing information.");
  }
}

async function createInvoice(req, res) {
  try {
    const tenantId = requireBillingTenantId(req);
    if (tenantId === 1) return res.status(400).json({ success: false, message: "Root tenant does not need a subscription." });
    const planId = req.body?.planId ? Number(req.body.planId) : null;
    const { invoice, quote } = await billing.createInvoice(tenantId, planId);
    return res.status(201).json({ success: true, invoice, quote });
  } catch (err) {
    return fail(res, err, "Could not create the invoice.");
  }
}

// Self-serve PGW checkout against ROOT gateway config. Session row carries
// tenant_id=1 so the existing callback verifies with root settings; the
// subject tenant + invoice ride in gateway_payload.initMeta.
async function checkout(req, res) {
  try {
    const tenantId = requireBillingTenantId(req);
    if (tenantId === 1) return res.status(400).json({ success: false, message: "Root tenant does not need a subscription." });
    const planId = req.body?.planId ? Number(req.body.planId) : null;
    const { invoice, quote, tenant } = await billing.createInvoice(tenantId, planId);
    if (quote.totalCents <= 0) {
      const paid = await billing.markInvoicePaid(invoice.id, { method: "proration_credit", ref: `credit:${invoice.id}`, amountCents: 0 });
      return res.json({ success: true, paid: true, invoice: paid.invoice, message: "Proration credit covered the full amount. Plan applied." });
    }
    const settings = await rootSettings();
    const publicCfg = pgw.getPublicPgwConfig(settings);
    if (!publicCfg.pgw_enabled) {
      return res.status(409).json({
        success: false, code: "ROOT_PGW_DISABLED", invoice,
        message: "Online payment is not configured on the platform yet. Use MFS Send Money with your slug as reference, or contact the platform team."
      });
    }
    const provider = pgw.getProvider(publicCfg.pgw_active_provider);
    const tranId = billing.generateTranId();
    const amount = billing.taka(quote.totalCents).toFixed(2);
    const inserted = await tenantContext.runUnscoped(() => db.query(
      `INSERT INTO pgw_checkout_sessions
         (tenant_id, tran_id, provider, purpose, customer_id, package_id, amount, currency, status, gateway_payload)
       VALUES (1, $1, $2, 'saas_renewal', NULL, $3, $4::numeric, 'BDT', 'initiated', $5::jsonb)
       RETURNING *`,
      [tranId, provider.id, String(quote.planId || ""), amount,
       JSON.stringify({ initMeta: { saasTenantId: tenantId, saasInvoiceId: invoice.id, returnOrigin: "saas_billing" } })]
    ));
    const sessionRow = inserted.rows[0];
    const baseUrl = pgw.resolveBaseUrl(req, settings);
    const callbackUrls = pgw.buildCallbackUrls(baseUrl, provider.id, tranId);
    let initResult;
    try {
      initResult = await provider.initiateCheckout({
        session: sessionRow,
        config: pgw.buildProviderConfig(provider.id, settings),
        callbackUrls,
        customer: {
          name: tenant.name || tenant.slug,
          phone: String(tenant.owner_phone || "").replace(/\D/g, "") || "01700000000",
          email: tenant.owner_email || "billing@faznetwork.local"
        }
      });
    } catch (providerErr) {
      await tenantContext.runUnscoped(() => db.query(
        "UPDATE pgw_checkout_sessions SET status = 'failed', updated_at = NOW() WHERE id = $1 AND credited_at IS NULL",
        [sessionRow.id]
      )).catch(() => {});
      return res.status(502).json({ success: false, code: providerErr?.code || "PGW_INIT_FAILED", invoice, message: providerErr?.message || "Unable to connect to the payment gateway right now." });
    }
    await tenantContext.runUnscoped(() => db.query(
      `UPDATE pgw_checkout_sessions SET status = 'pending',
         gateway_payment_id = COALESCE($2, gateway_payment_id),
         gateway_payload = gateway_payload || $3::jsonb, updated_at = NOW()
       WHERE id = $1`,
      [sessionRow.id, initResult.gatewayPaymentId || null, JSON.stringify({ initResponse: initResult.raw || {} })]
    ));
    return res.status(201).json({
      success: true, invoice, tran_id: tranId, provider: provider.id,
      amount: Number(amount), checkout_url: initResult.checkoutUrl
    });
  } catch (err) {
    console.error("[SaaS Billing] checkout failed:", err?.message || err);
    return fail(res, err, "Could not start checkout.");
  }
}

async function claimMfs(req, res) {
  try {
    const tenantId = requireBillingTenantId(req);
    if (tenantId === 1) return res.status(400).json({ success: false, message: "Root tenant does not need a subscription." });
    let invoiceId = Number(req.body?.invoiceId || 0);
    if (!invoiceId) {
      const planId = req.body?.planId ? Number(req.body.planId) : null;
      const created = await billing.createInvoice(tenantId, planId);
      invoiceId = created.invoice.id;
    }
    const result = await billing.claimMfsPayment(tenantId, invoiceId, req.body?.trxId);
    return res.json({ success: true, invoice: result.invoice, alreadyPaid: Boolean(result.alreadyPaid), message: "Payment verified. Subscription renewed." });
  } catch (err) {
    return fail(res, err, "Could not verify this TrxID.");
  }
}

async function invoicePdf(req, res) {
  try {
    const tenantId = requireBillingTenantId(req);
    const isRootSuperAdmin = tenantId === 1 && String(req.session?.role || "").trim().toLowerCase() === "super_admin";
    const invoiceId = Number(req.params.id);
    const found = await tenantContext.runUnscoped(() => db.query(
      `SELECT i.*, t.name AS tenant_name, t.slug AS tenant_slug, t.owner_email, t.owner_phone
         FROM tenant_invoices i JOIN tenants t ON t.id = i.tenant_id
        WHERE i.id = $1 LIMIT 1`,
      [invoiceId]
    ));
    const invoice = found.rows?.[0];
    if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found." });
    if (!isRootSuperAdmin && Number(invoice.tenant_id) !== tenantId) {
      return res.status(403).json({
        success: false,
        code: "FORBIDDEN_INVOICE_ACCESS",
        message: "Forbidden: you do not have access to this invoice."
      });
    }

    // Platform-to-tenant billing documents are branded from the ROOT/platform
    // settings, never from the billed tenant and never from a hardcoded name.
    const pdfBranding = require("../services/pdfBranding");
    const invoicePdfService = require("../services/invoicePdfService");
    const { brandFilePrefix } = require("../services/tenantBrand");
    const { brand, settings, tenantId: platformTenantId } = await pdfBranding.resolveDocumentBrand({ platform: true });

    const date = (value) => {
      const parsed = value ? new Date(value) : null;
      return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : "—";
    };
    const subtotal = billing.taka(invoice.subtotal_cents);
    const credit = billing.taka(invoice.proration_credit_cents);
    const total = billing.taka(invoice.total_cents);
    const paid = billing.taka(invoice.paid_cents);
    const status = String(invoice.status || "pending").toLowerCase() === "paid" ? "PAID"
      : String(invoice.status || "").toLowerCase() === "void" ? "VOID" : "UNPAID";

    const meta = [
      { label: "Issue Date", value: date(invoice.created_at) },
      { label: "Due Date", value: date(invoice.due_at) }
    ];
    if (invoice.paid_at) meta.push({ label: "Payment Date", value: date(invoice.paid_at) });

    const paymentLines = [];
    if (status === "PAID") {
      paymentLines.push(`Paid via ${invoice.payment_method || "platform billing"}${invoice.payment_ref ? ` — Ref: ${invoice.payment_ref}` : ""}`);
    } else {
      const mfs = ["bkash", "nagad", "rocket", "upay"]
        .map((key) => ({ key, number: String(settings[`mfs_${key}_number`] || "").trim() }))
        .filter((entry) => entry.number)
        .map((entry) => `${entry.key}: ${entry.number}`);
      paymentLines.push(mfs.length ? `Send Money: ${mfs.join("  |  ")}` : "Please pay through the Billing & Plan page or contact platform billing.");
      paymentLines.push(`Reference: ${invoice.tenant_slug || "your workspace slug"}`);
    }

    const billTo = {
      heading: "BILL TO",
      name: String(invoice.tenant_name || invoice.tenant_slug || "Workspace"),
      lines: [
        `Workspace: ${invoice.tenant_slug || "—"}`,
        invoice.owner_email ? `Billing email: ${invoice.owner_email}` : "",
        invoice.owner_phone ? `Phone: ${invoice.owner_phone}` : "",
        `Plan: ${invoice.plan_name || "—"} (${invoice.kind || "renew"})`
      ].filter(Boolean)
    };

    const buffer = await invoicePdfService.buildDocument({
      brand, settings, tenantId: platformTenantId, platform: true,
      doc: {
        title: "INVOICE",
        numberLabel: "Invoice #",
        number: String(invoice.invoice_number || invoice.id),
        meta,
        status,
        billTo,
        items: [{
          description: `SaaS subscription — ${invoice.plan_name || "Platform plan"} (${invoice.kind || "renew"})`,
          cycle: `${Number(invoice.days || 30)} days`,
          amount: subtotal
        }],
        cycleHeader: "Period",
        subtotal,
        discountAmount: credit,
        discountLabel: "Proration credit",
        grandTotal: total,
        totalLabel: status === "PAID" ? "Total Paid" : "Total Due",
        balanceDue: status === "PAID" ? 0 : Math.max(0, total - paid),
        paymentHeading: status === "PAID" ? "Payment Details" : "Payment Instructions",
        paymentLines,
        docWord: "invoice"
      }
    });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${brandFilePrefix(brand, platformTenantId)}-${invoice.invoice_number || "SaaS-Invoice-" + invoice.id}.pdf"`);
    res.setHeader("Cache-Control", "no-store");
    return res.send(buffer);
  } catch (err) {
    console.error("[SaaS Billing] invoice PDF failed:", err?.message || err);
    return fail(res, err, "Could not generate the invoice PDF.");
  }
}

async function overview(req, res) {
  try {
    return res.set("Cache-Control", "no-store").json({ success: true, overview: await billing.getBillingOverview() });
  } catch (err) {
    return fail(res, err, "Could not load the SaaS overview.");
  }
}

module.exports = { billingMe, createInvoice, checkout, claimMfs, invoicePdf, overview };

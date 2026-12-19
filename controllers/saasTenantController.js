"use strict";

const db = require("../db");
const tenantContext = require("../services/tenantContext");
const appSettingsService = require("../services/appSettings");
const whatsappService = require("../services/whatsappService");
const emailService = require("../services/emailService");
const saasTenantService = require("../services/saasTenantService");
const saasPlanService = require("../services/saasPlanService");
const { resolveBaseDomain } = require("../middleware/tenantResolver");

function requireRootTenant(req, res, next) {
  const isRoot = req.isRootTenant === true;
  if (!isRoot) {
    return res.status(403).json({
      success: false,
      code: "ROOT_TENANT_ONLY",
      message: "SaaS tenant management is restricted to the root platform administrator."
    });
  }
  return next();
}

async function listTenants(req, res) {
  try {
    const tenants = await saasTenantService.listTenants();
    return res.set("Cache-Control", "no-store").json({
      success: true,
      baseDomain: resolveBaseDomain(req),
      sharedAppUrl: saasTenantService.resolveSharedAppBaseUrl(req),
      tenants
    });
  } catch (err) {
    console.error("[SaaS] List tenants failed:", err?.message || err);
    return res.status(503).json({ success: false, message: "Unable to load SaaS tenants." });
  }
}

async function createTenant(req, res) {
  try {
    const result = await saasTenantService.createAndInviteTenant(req.body || {}, req);
    return res.status(201).json({
      success: true,
      tenant: result.tenant,
      inviteUrl: result.inviteUrl,
      inviteExpiresAt: result.inviteExpiresAt,
      emailSent: result.emailSent,
      emailError: result.emailError,
      message: result.emailSent
        ? "Tenant created and activation invitation email sent."
        : `Tenant created, but email delivery failed (${result.emailError || "check email settings"}). Share the activation link manually.`
    });
  } catch (err) {
    if (err?.code === "23505") {
      return res.status(409).json({
        success: false,
        message: "A tenant with this subdomain slug or custom domain already exists."
      });
    }
    return res.status(err?.statusCode || 400).json({
      success: false,
      code: err?.code || "TENANT_CREATE_FAILED",
      message: err?.message || "Could not create tenant."
    });
  }
}

async function resendInvite(req, res) {
  try {
    const result = await saasTenantService.resendTenantInvite(req.params.id, req);
    return res.json({
      success: true,
      inviteUrl: result.inviteUrl,
      inviteExpiresAt: result.inviteExpiresAt,
      emailSent: result.emailSent,
      emailError: result.emailError,
      message: result.emailSent
        ? "Replacement invitation email sent."
        : `Invitation regenerated, but email failed (${result.emailError || "check email settings"}).`
    });
  } catch (err) {
    return res.status(err?.statusCode || 400).json({
      success: false,
      message: err?.message || "Could not resend invitation."
    });
  }
}

async function renewTenant(req, res) {
  try {
    const result = await saasTenantService.renewTenant(req.params.id, {
      days: req.body?.days ?? req.body?.days_added ?? 30,
      amount: req.body?.amount ?? 0,
      note: req.body?.note || "",
      actorUserId: req.session?.userId || null
    });
    return res.json({
      success: true,
      tenant: result.tenant,
      payment: result.payment,
      message: `Tenant subscription extended by ${result.payment.days_added} day(s).`
    });
  } catch (err) {
    return res.status(err?.statusCode || 400).json({
      success: false,
      message: err?.message || "Could not renew tenant."
    });
  }
}

async function updateStatus(req, res) {
  try {
    const tenant = await saasTenantService.setTenantStatus(req.params.id, req.body?.status);
    return res.json({
      success: true,
      tenant,
      message: `Tenant status updated to ${tenant.status}.`
    });
  } catch (err) {
    return res.status(err?.statusCode || 400).json({
      success: false,
      message: err?.message || "Could not update tenant status."
    });
  }
}

async function deleteTenant(req, res) {
  try {
    const result = await saasTenantService.deleteTenant(req.params.id, req.body?.confirmSlug);
    const totalRows = Object.values(result.deleted || {}).reduce((a, n) => a + Number(n || 0), 0);
    return res.json({
      success: true,
      tenant: result.tenant,
      deletedRows: totalRows,
      message: `Tenant "${result.tenant.name}" (${result.tenant.slug}) and all its data were permanently deleted.`
    });
  } catch (err) {
    return res.status(err?.statusCode || 400).json({
      success: false,
      message: err?.message || "Could not delete tenant."
    });
  }
}

async function updateTenant(req, res) {
  try {
    const tenant = await saasTenantService.updateTenant(req.params.id, req.body || {});
    return res.json({
      success: true,
      tenant,
      message: "Tenant plan and quotas updated."
    });
  } catch (err) {
    if (err?.code === "23505") {
      return res.status(409).json({ success: false, message: "Custom domain is already assigned to another tenant." });
    }
    return res.status(err?.statusCode || 400).json({
      success: false,
      message: err?.message || "Could not update tenant."
    });
  }
}

async function listPlans(req, res) {
  try {
    const plans = await saasPlanService.listPlans({ includeInactive: true });
    return res.set("Cache-Control", "no-store").json({ success: true, plans });
  } catch (err) {
    console.error("[SaaS] List plans failed:", err?.message || err);
    return res.status(503).json({ success: false, message: "Unable to load SaaS plans." });
  }
}

async function listPublicPlans(req, res) {
  try {
    const plans = await saasPlanService.listPlans({ includeInactive: false });
    return res.set("Cache-Control", "no-store").json({
      success: true,
      baseDomain: resolveBaseDomain(req),
      plans
    });
  } catch (err) {
    console.error("[SaaS] List public plans failed:", err?.message || err);
    return res.status(503).json({ success: false, message: "Unable to load SaaS pricing plans." });
  }
}

async function createPlan(req, res) {
  try {
    const plan = await saasPlanService.createPlan(req.body || {});
    return res.status(201).json({ success: true, plan, message: "SaaS plan created." });
  } catch (err) {
    if (err?.code === "23505") {
      return res.status(409).json({ success: false, message: "A SaaS plan with this slug already exists." });
    }
    return res.status(err?.statusCode || 400).json({ success: false, message: err?.message || "Could not create SaaS plan." });
  }
}

async function updatePlan(req, res) {
  try {
    const plan = await saasPlanService.updatePlan(req.params.id, req.body || {});
    return res.json({ success: true, plan, message: "SaaS plan updated." });
  } catch (err) {
    if (err?.code === "23505") {
      return res.status(409).json({ success: false, message: "A SaaS plan with this slug already exists." });
    }
    return res.status(err?.statusCode || 400).json({ success: false, message: err?.message || "Could not update SaaS plan." });
  }
}

async function deletePlan(req, res) {
  try {
    const deleted = await saasPlanService.deletePlan(req.params.id);
    return res.json({ success: true, deleted, message: "SaaS plan deleted." });
  } catch (err) {
    return res.status(err?.statusCode || 400).json({ success: false, message: err?.message || "Could not delete SaaS plan." });
  }
}

async function checkSlug(req, res) {
  try {
    const result = await saasPlanService.checkSlugAvailability(req.query?.slug || "");
    return res.json({ success: true, ...result, baseDomain: resolveBaseDomain(req) });
  } catch (err) {
    return res.status(err?.statusCode || 400).json({ success: false, available: false, message: err?.message || "Invalid slug." });
  }
}

async function notifyRootNewSignupRequest(requestRow, req = null) {
  if (!requestRow) return;
  return tenantContext.runWithTenant(1, async () => {
    let settings = {};
    try {
      settings = await appSettingsService.getAllSettings();
    } catch (err) {
      console.warn("[SaaS] Root signup alert settings unavailable:", err?.message || err);
    }

    let planName = "Custom / Manual";
    if (requestRow.plan_id) {
      try {
        const plan = await saasPlanService.getPlanById(requestRow.plan_id);
        if (plan?.name) planName = plan.name;
      } catch (err) {
        console.warn("[SaaS] Could not resolve requested plan name for alert:", err?.message || err);
      }
    }

    const baseUrl = saasTenantService.resolveSharedAppBaseUrl(req);
    const reviewUrl = `${baseUrl}/admin/saas/tenants`;
    const message = [
      "New ISP SaaS Signup Request",
      `ISP: ${requestRow.isp_name || "-"}`,
      `Owner: ${requestRow.owner_name || "-"}`,
      `Phone: ${requestRow.owner_phone || "N/A"}`,
      `Email: ${requestRow.owner_email || "-"}`,
      `Plan: ${planName}`,
      `Review: ${reviewUrl}`
    ].join("\n");

    const whatsappTo = String(process.env.ROOT_ADMIN_WHATSAPP || settings.whatsapp_number || "").replace(/\D/g, "");
    if (whatsappTo) {
      try {
        await whatsappService.sendMessage({
          to: whatsappTo,
          message,
          event: "saas_signup_request",
          tenantId: 1
        });
      } catch (err) {
        console.warn("[SaaS] WhatsApp Root signup alert failed:", err?.message || err);
      }
    }

    const adminEmail = String(process.env.ROOT_ADMIN_EMAIL || settings.support_email || settings.admin_email || "").trim();
    if (adminEmail) {
      try {
        await emailService.sendEmail({
          to: adminEmail,
          subject: `New ISP Signup Request: ${requestRow.isp_name || requestRow.owner_email || "Workspace"}`,
          text: message,
          event: "saas_signup_request",
          tenantId: 1
        });
      } catch (err) {
        console.warn("[SaaS] Email Root signup alert failed:", err?.message || err);
      }
    }
  });
}

async function submitSignupRequest(req, res) {
  try {
    const requestRow = await saasPlanService.createSignupRequest(req.body || {});
    Promise.resolve()
      .then(() => notifyRootNewSignupRequest(requestRow, req))
      .catch((notifyErr) => {
        console.warn("[SaaS] Root signup alert failed:", notifyErr?.message || notifyErr);
      });
    return res.status(201).json({
      success: true,
      request: requestRow,
      message: "Your ISP workspace request has been submitted! We will review and send your activation email shortly."
    });
  } catch (err) {
    return res.status(err?.statusCode || 400).json({
      success: false,
      code: err?.code || "SIGNUP_REQUEST_FAILED",
      message: err?.message || "Could not submit signup request."
    });
  }
}

async function listSignupRequests(req, res) {
  try {
    const requests = await saasPlanService.listSignupRequests({ status: req.query?.status || "all" });
    return res.set("Cache-Control", "no-store").json({ success: true, requests });
  } catch (err) {
    console.error("[SaaS] List signup requests failed:", err?.message || err);
    return res.status(503).json({ success: false, message: "Unable to load signup requests." });
  }
}

async function approveSignupRequest(req, res) {
  try {
    const result = await saasPlanService.approveSignupRequest(req.params.id, {
      actorUserId: req.session?.userId || null,
      req,
      overrides: req.body || {}
    });
    return res.status(201).json({
      success: true,
      request: result.request,
      tenant: result.tenant,
      inviteUrl: result.inviteUrl,
      emailSent: result.emailSent,
      emailError: result.emailError,
      message: result.emailSent
        ? "Signup request approved! Tenant created and invitation email sent."
        : `Signup request approved & tenant created, but email failed (${result.emailError || "check email settings"}).`
    });
  } catch (err) {
    if (err?.code === "23505") {
      return res.status(409).json({ success: false, message: "A tenant with this subdomain slug already exists." });
    }
    return res.status(err?.statusCode || 400).json({ success: false, message: err?.message || "Could not approve signup request." });
  }
}

async function rejectSignupRequest(req, res) {
  try {
    const requestRow = await saasPlanService.rejectSignupRequest(req.params.id, {
      actorUserId: req.session?.userId || null,
      notes: req.body?.notes || ""
    });
    return res.json({ success: true, request: requestRow, message: "Signup request rejected." });
  } catch (err) {
    return res.status(err?.statusCode || 400).json({ success: false, message: err?.message || "Could not reject signup request." });
  }
}

async function renderSaasPricingPage(req, res) {
  try {
    const plans = await saasPlanService.listPlans({ includeInactive: false });
    return res.render("saas-pricing", {
      plans,
      baseDomain: resolveBaseDomain(req)
    });
  } catch (err) {
    console.error("[SaaS] Render pricing page failed:", err?.message || err);
    return res.render("saas-pricing", {
      plans: [],
      baseDomain: resolveBaseDomain(req)
    });
  }
}

async function listPayments(req, res) {
  try {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ success: false, message: "Invalid tenant ID." });
    }
    const result = await db.query(
      "SELECT * FROM tenant_subscription_payments WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50",
      [id]
    );
    return res.json({ success: true, payments: result.rows || [] });
  } catch (err) {
    return res.status(503).json({ success: false, message: "Unable to load subscription payments." });
  }
}

async function workspaceStatus(req, res) {
  try {
    const data = await saasTenantService.getTenantWorkspaceStatus(req.tenantId);
    return res.set("Cache-Control", "no-store").json({ success: true, workspace: data });
  } catch (err) {
    return res.status(503).json({ success: false, message: "Unable to load workspace status." });
  }
}

async function renderAcceptInvitePage(req, res) {
  const token = String(req.query?.token || "").trim();
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  if (!token) {
    return res.status(400).render("accept-tenant-invite", {
      title: "Activate ISP Workspace",
      token: "",
      invite: null,
      error: "Missing invitation token."
    });
  }
  try {
    const invite = await saasTenantService.lookupInviteByToken(token);
    if (!invite || !invite.valid) {
      return res.status(410).render("accept-tenant-invite", {
        title: "Activate ISP Workspace",
        token: "",
        invite: null,
        error: "This invitation link is invalid, expired, or has already been used."
      });
    }
    return res.render("accept-tenant-invite", {
      title: `Activate ${invite.name} Workspace`,
      token,
      invite,
      error: null
    });
  } catch (err) {
    return res.status(503).render("accept-tenant-invite", {
      title: "Activate ISP Workspace",
      token: "",
      invite: null,
      error: "Invitation verification is temporarily unavailable."
    });
  }
}

async function acceptInviteApi(req, res) {
  try {
    const result = await saasTenantService.acceptTenantInvite({
      token: req.body?.token,
      username: req.body?.username,
      password: req.body?.password
    });
    return res.json({
      success: true,
      tenant: { id: result.tenant.id, slug: result.tenant.slug, name: result.tenant.name, status: result.tenant.status },
      username: result.adminUser.username,
      redirect: "/login",
      message: "Workspace activated! Sign in with your new admin username and password."
    });
  } catch (err) {
    return res.status(err?.statusCode || 400).json({
      success: false,
      code: err?.code || "INVITE_ACCEPT_FAILED",
      message: err?.message || "Could not activate workspace."
    });
  }
}

module.exports = {
  requireRootTenant,
  listTenants,
  createTenant,
  resendInvite,
  renewTenant,
  updateStatus,
  deleteTenant,
  updateTenant,
  listPayments,
  listPlans,
  listPublicPlans,
  createPlan,
  updatePlan,
  deletePlan,
  checkSlug,
  submitSignupRequest,
  listSignupRequests,
  approveSignupRequest,
  rejectSignupRequest,
  renderSaasPricingPage,
  workspaceStatus,
  renderAcceptInvitePage,
  acceptInviteApi
};

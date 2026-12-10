"use strict";

const db = require("../db");
const saasTenantService = require("../services/saasTenantService");
const { resolveBaseDomain } = require("../middleware/tenantResolver");

function requireRootTenant(req, res, next) {
  const isRoot = req.isRootTenant === true || Number(req.tenantId || 1) === 1;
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
    const data = await saasTenantService.getTenantWorkspaceStatus(req.tenantId || 1);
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
  listPayments,
  workspaceStatus,
  renderAcceptInvitePage,
  acceptInviteApi
};

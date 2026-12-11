"use strict";

const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");
const db = require("../db");
const emailService = require("./emailService");
const tenantContext = require("./tenantContext");
const { resolveBaseDomain, invalidateTenantCache } = require("../middleware/tenantResolver");

const RESERVED_SLUGS = new Set([
  "www",
  "api",
  "admin",
  "root",
  "default",
  "mail",
  "ftp",
  "status",
  "app",
  "billing",
  "portal",
  "support"
]);

const INVITE_TTL_MS = 72 * 60 * 60 * 1000; // 72 hours

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[ch]));
}

function normalizeSlug(raw) {
  const slug = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/.test(slug)) {
    throw Object.assign(
      new Error("Subdomain slug must be 3–50 lowercase letters, numbers, or hyphens."),
      { statusCode: 400, code: "INVALID_SLUG" }
    );
  }
  if (RESERVED_SLUGS.has(slug)) {
    throw Object.assign(
      new Error(`Subdomain "${slug}" is reserved. Choose a different subdomain.`),
      { statusCode: 400, code: "RESERVED_SLUG" }
    );
  }
  return slug;
}

function normalizeEmail(raw) {
  const email = String(raw || "").trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(new Error("Enter a valid owner email address."), {
      statusCode: 400,
      code: "INVALID_EMAIL"
    });
  }
  return email;
}

function normalizeCustomDomain(raw) {
  const value = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "");
  if (!value) return null;
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(value) || value.length > 253) {
    throw Object.assign(new Error("Enter a valid custom domain (e.g. billing.myisp.com)."), {
      statusCode: 400,
      code: "INVALID_CUSTOM_DOMAIN"
    });
  }
  return value;
}

function createInvitationToken() {
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  return { token, tokenHash };
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function buildTenantBaseUrl({ slug, req }) {
  // The tenant's canonical public origin: https://<slug>.<baseDomain>.
  // Seeded into tenant_settings.public_base_url at creation so callbacks
  // and public links default to the tenant's own subdomain. Empty when no
  // base domain can be resolved (local dev): callers fall back to the
  // request host instead of seeding a wrong origin.
  const baseDomain = resolveBaseDomain(req);
  if (!baseDomain || baseDomain === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(baseDomain)) return "";
  const proto = String(req?.headers?.["x-forwarded-proto"] || req?.protocol || "https")
    .split(",")[0]
    .trim();
  const safeProto = proto === "http" ? "http" : "https";
  return `${safeProto}://${slug}.${baseDomain}`;
}

function buildTenantInviteUrl({ slug, token, req }) {
  const baseDomain = resolveBaseDomain(req);
  const proto = String(req?.headers?.["x-forwarded-proto"] || req?.protocol || "https")
    .split(",")[0]
    .trim();
  const safeProto = proto === "http" ? "http" : "https";
  if (baseDomain && baseDomain !== "localhost" && !/^\d+\.\d+\.\d+\.\d+$/.test(baseDomain)) {
    return `${safeProto}://${slug}.${baseDomain}/accept-tenant-invite?token=${encodeURIComponent(token)}`;
  }
  const host = String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "localhost:3000")
    .split(",")[0]
    .trim();
  return `${safeProto}://${host}/accept-tenant-invite?token=${encodeURIComponent(token)}`;
}

async function sendTenantInvitationEmail({ tenant, inviteUrl, expiresAt, emailSvc = emailService }) {
  const expText = new Date(expiresAt).toLocaleString("en-GB", {
    timeZone: "Asia/Dhaka",
    dateStyle: "medium",
    timeStyle: "short"
  });
  const subject = `Activate your ${tenant.name} ISP SaaS Workspace`;
  const text = [
    `Hello,`,
    ``,
    `Your white-label ISP Billing & Network workspace for "${tenant.name}" is ready to activate.`,
    ``,
    `Activation Link: ${inviteUrl}`,
    `Plan: ${tenant.plan_name} (Max ${tenant.max_customers} customers · ${tenant.max_routers} routers)`,
    `This invitation link expires on ${expText} (BDT).`,
    ``,
    `Open the link to choose your admin username and password.`
  ].join("\n");

  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#0f172a;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px">
      <div style="font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#1d4ed8;margin-bottom:8px">ISP SaaS Workspace Invitation</div>
      <h2 style="margin:0 0 12px;font-size:22px;color:#0f172a">Welcome, ${escapeHtml(tenant.name)}</h2>
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#475569">
        Your dedicated white-label ISP billing workspace has been created. Click the button below to choose your administrator username and password and activate your dashboard.
      </p>
      <div style="margin:22px 0;text-align:center">
        <a href="${escapeHtml(inviteUrl)}" style="display:inline-block;padding:12px 24px;background:#1d4ed8;color:#ffffff;text-decoration:none;border-radius:10px;font-weight:700;font-size:14px">Activate Workspace</a>
      </div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;font-size:13px;color:#334155">
        <div><strong>Plan:</strong> ${escapeHtml(tenant.plan_name)}</div>
        <div><strong>Quotas:</strong> Up to ${Number(tenant.max_customers)} customers · ${Number(tenant.max_routers)} MikroTik routers</div>
        <div><strong>Link expires:</strong> ${escapeHtml(expText)} (BDT)</div>
      </div>
      <p style="margin:16px 0 0;font-size:12px;color:#64748b;word-break:break-all">Direct link: ${escapeHtml(inviteUrl)}</p>
    </div>
  `;

  try {
    const res = await emailSvc.sendEmail({
      to: tenant.owner_email,
      subject,
      text,
      html
    });
    return {
      emailSent: Boolean(res && res.success),
      emailError: res && !res.success ? res.error || "Email delivery failed." : null
    };
  } catch (err) {
    return {
      emailSent: false,
      emailError: String(err?.message || err)
    };
  }
}

async function createAndInviteTenant(input = {}, req = null, deps = {}) {
  const dbModule = deps.db || db;
  const emailSvc = deps.emailService || emailService;

  const name = String(input.name || "").trim().slice(0, 160);
  if (!name || name.length < 2) {
    throw Object.assign(new Error("ISP / Company Name is required (at least 2 characters)."), {
      statusCode: 400,
      code: "INVALID_NAME"
    });
  }
  const slug = normalizeSlug(input.slug || input.subdomain);
  const ownerEmail = normalizeEmail(input.owner_email || input.ownerEmail);
  const customDomain = normalizeCustomDomain(input.custom_domain || input.customDomain);
  const planIdRaw = input.plan_id ?? input.planId;
  const planId = planIdRaw === null || planIdRaw === undefined || planIdRaw === ""
    ? null
    : Number.parseInt(String(planIdRaw), 10);
  if (planId !== null && (!Number.isInteger(planId) || planId < 1)) {
    throw Object.assign(new Error("Invalid SaaS plan ID."), { statusCode: 400 });
  }

  let matchedPlan = null;
  if (planId !== null && typeof dbModule.query === "function") {
    try {
      const pRes = await dbModule.query("SELECT * FROM saas_plans WHERE id = $1 LIMIT 1", [planId]);
      matchedPlan = pRes.rows?.[0] || null;
    } catch (_) {}
  }

  const planName = String(input.plan_name || input.planName || matchedPlan?.name || "Standard").trim().slice(0, 80) || "Standard";
  const monthlyFee = Number(input.monthly_fee ?? input.monthlyFee ?? matchedPlan?.monthly_price ?? 0);
  const maxCustomers = Number.parseInt(String(input.max_customers ?? input.maxCustomers ?? matchedPlan?.max_customers ?? 500), 10);
  const maxRouters = Number.parseInt(String(input.max_routers ?? input.maxRouters ?? matchedPlan?.max_routers ?? 5), 10);
  const validityDays = Number.parseInt(String(input.validity_days ?? input.validityDays ?? matchedPlan?.validity_days ?? 30), 10);
  const vpnClientIdRaw = input.vpn_client_id ?? input.vpnClientId;
  const vpnClientId = vpnClientIdRaw === null || vpnClientIdRaw === undefined || vpnClientIdRaw === ""
    ? null
    : Number.parseInt(String(vpnClientIdRaw), 10);

  if (!Number.isFinite(monthlyFee) || monthlyFee < 0) {
    throw Object.assign(new Error("Monthly fee must be 0 or greater."), { statusCode: 400 });
  }
  if (!Number.isInteger(maxCustomers) || maxCustomers < 1 || maxCustomers > 1000000) {
    throw Object.assign(new Error("Max customers must be between 1 and 1,000,000."), { statusCode: 400 });
  }
  if (!Number.isInteger(maxRouters) || maxRouters < 1 || maxRouters > 500) {
    throw Object.assign(new Error("Max routers must be between 1 and 500."), { statusCode: 400 });
  }
  if (!Number.isInteger(validityDays) || validityDays < 1 || validityDays > 3650) {
    throw Object.assign(new Error("Validity days must be between 1 and 3650."), { statusCode: 400 });
  }
  if (vpnClientId !== null && (!Number.isInteger(vpnClientId) || vpnClientId < 1)) {
    throw Object.assign(new Error("Invalid VPN client ID."), { statusCode: 400 });
  }

  const { token, tokenHash } = createInvitationToken();
  const inviteExpiresAt = new Date(Date.now() + INVITE_TTL_MS);
  const tenantExpiresAt = new Date(Date.now() + validityDays * 86400 * 1000);

  const created = await dbModule.withTransaction(async (client) => {
    const tRes = await client.query(
      `INSERT INTO tenants
         (slug, name, owner_email, subdomain, custom_domain, is_root, status, plan_id, plan_name, monthly_fee, max_customers, max_routers, vpn_client_id, expires_at)
       VALUES ($1, $2, $3, $1, $4, FALSE, 'pending_invite', $5, $6, $7::numeric, $8, $9, $10, $11::timestamptz)
       RETURNING *`,
      [
        slug,
        name,
        ownerEmail,
        customDomain,
        matchedPlan ? matchedPlan.id : planId,
        planName,
        monthlyFee.toFixed(2),
        maxCustomers,
        maxRouters,
        vpnClientId,
        tenantExpiresAt.toISOString()
      ]
    );
    const tenant = tRes.rows[0];

    // Every tenant gets its own canonical direct POP ("FAZ Main (Direct)"):
    // the fallback for owner-created customers without a POP. Its identity
    // is (tenant_id, name), so the seed must carry this tenant's id.
    await client.query(
      `INSERT INTO pops (tenant_id, name, area_zone, commission_type, commission_rate, status)
       VALUES ($1, 'FAZ Main (Direct)', 'Central', 'percentage', 0.00, 'active')
       ON CONFLICT (tenant_id, name) WHERE reseller_id IS NULL AND name = 'FAZ Main (Direct)' DO NOTHING`,
      [tenant.id]
    );

    await client.query(
      `INSERT INTO tenant_settings (tenant_id, key, value, updated_at)
       VALUES ($1, 'company_name', $2, NOW())
       ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [tenant.id, tenant.name]
    );

    // Default the tenant's public base URL to its own subdomain, so PGW
    // callbacks and signed public links resolve to this tenant's host
    // instead of the root domain.
    const tenantBaseUrl = buildTenantBaseUrl({ slug: tenant.slug, req });
    if (tenantBaseUrl) {
      await client.query(
        `INSERT INTO tenant_settings (tenant_id, key, value, updated_at)
         VALUES ($1, 'public_base_url', $2, NOW())
         ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [tenant.id, tenantBaseUrl]
      );
    }

    await client.query(
      `INSERT INTO tenant_invitations (tenant_id, email, token_hash, expires_at)
       VALUES ($1, $2, $3, $4::timestamptz)`,
      [tenant.id, ownerEmail, tokenHash, inviteExpiresAt.toISOString()]
    );

    return tenant;
  });

  invalidateTenantCache();
  const inviteUrl = buildTenantInviteUrl({ slug: created.slug, token, req });
  const delivery = await sendTenantInvitationEmail({
    tenant: created,
    inviteUrl,
    expiresAt: inviteExpiresAt,
    emailSvc
  });

  return {
    tenant: created,
    inviteUrl,
    inviteExpiresAt: inviteExpiresAt.toISOString(),
    ...delivery
  };
}

async function resendTenantInvite(tenantId, req = null, deps = {}) {
  const dbModule = deps.db || db;
  const emailSvc = deps.emailService || emailService;
  const id = Number.parseInt(String(tenantId), 10);
  if (!Number.isInteger(id) || id <= 1) {
    throw Object.assign(new Error("Valid non-root tenant ID is required."), { statusCode: 400 });
  }

  const { token, tokenHash } = createInvitationToken();
  const inviteExpiresAt = new Date(Date.now() + INVITE_TTL_MS);

  const tenant = await dbModule.withTransaction(async (client) => {
    const found = await client.query("SELECT * FROM tenants WHERE id = $1 FOR UPDATE", [id]);
    const row = found.rows?.[0];
    if (!row) throw Object.assign(new Error("Tenant not found."), { statusCode: 404 });
    if (row.is_root) throw Object.assign(new Error("Root tenant cannot be invited."), { statusCode: 400 });
    if (row.status !== "pending_invite") {
      throw Object.assign(new Error("Tenant has already been activated."), { statusCode: 409 });
    }
    await client.query(
      "UPDATE tenant_invitations SET expires_at = NOW() WHERE tenant_id = $1 AND accepted_at IS NULL",
      [row.id]
    );
    await client.query(
      `INSERT INTO tenant_invitations (tenant_id, email, token_hash, expires_at)
       VALUES ($1, $2, $3, $4::timestamptz)`,
      [row.id, row.owner_email, tokenHash, inviteExpiresAt.toISOString()]
    );
    return row;
  });

  const inviteUrl = buildTenantInviteUrl({ slug: tenant.slug, token, req });
  const delivery = await sendTenantInvitationEmail({
    tenant,
    inviteUrl,
    expiresAt: inviteExpiresAt,
    emailSvc
  });

  return {
    tenant,
    inviteUrl,
    inviteExpiresAt: inviteExpiresAt.toISOString(),
    ...delivery
  };
}

async function lookupInviteByToken(token, deps = {}) {
  const dbModule = deps.db || db;
  const raw = String(token || "").trim();
  if (!raw || raw.length < 20) return null;
  const result = await dbModule.query(
    `SELECT ti.id AS invitation_id, ti.tenant_id, ti.email, ti.expires_at AS invite_expires_at, ti.accepted_at,
            t.slug, t.name, t.subdomain, t.status AS tenant_status, t.plan_name, t.max_customers, t.max_routers
       FROM tenant_invitations ti
       JOIN tenants t ON t.id = ti.tenant_id
      WHERE ti.token_hash = $1
      LIMIT 1`,
    [hashToken(raw)]
  );
  const row = result.rows?.[0];
  if (!row) return null;
  const expired = new Date(row.invite_expires_at).getTime() <= Date.now();
  return {
    ...row,
    valid: !row.accepted_at && !expired && row.tenant_status === "pending_invite",
    expired
  };
}

async function acceptTenantInvite({ token, username, password }, deps = {}) {
  const dbModule = deps.db || db;
  const cleanToken = String(token || "").trim();
  const cleanUsername = String(username || "").trim();
  const rawPassword = String(password || "");

  if (!cleanToken || cleanToken.length < 20) {
    throw Object.assign(new Error("Invalid invitation token."), { statusCode: 400, code: "INVALID_TOKEN" });
  }
  if (!/^[a-zA-Z0-9._-]{3,60}$/.test(cleanUsername)) {
    throw Object.assign(
      new Error("Username must be 3–60 characters (letters, digits, dot, underscore, hyphen)."),
      { statusCode: 400, code: "INVALID_USERNAME" }
    );
  }
  if (rawPassword.length < 8 || rawPassword.length > 128) {
    throw Object.assign(new Error("Password must be between 8 and 128 characters."), {
      statusCode: 400,
      code: "WEAK_PASSWORD"
    });
  }

  const passwordHash = await bcrypt.hash(rawPassword, 12);

  const outcome = await dbModule.withTransaction(async (client) => {
    const invRes = await client.query(
      `SELECT ti.id, ti.tenant_id, ti.email, ti.expires_at, ti.accepted_at,
              t.slug, t.name, t.status AS tenant_status
         FROM tenant_invitations ti
         JOIN tenants t ON t.id = ti.tenant_id
        WHERE ti.token_hash = $1
        FOR UPDATE OF ti`,
      [hashToken(cleanToken)]
    );
    const inv = invRes.rows?.[0];
    if (!inv || inv.accepted_at || new Date(inv.expires_at).getTime() <= Date.now() || inv.tenant_status !== "pending_invite") {
      throw Object.assign(new Error("This invitation link is invalid, expired, or already used."), {
        statusCode: 410,
        code: "INVITE_EXPIRED_OR_USED"
      });
    }

    const dupUser = await client.query(
      "SELECT id FROM admin_users WHERE LOWER(username) = LOWER($1) LIMIT 1",
      [cleanUsername]
    );
    if (dupUser.rows?.length) {
      throw Object.assign(new Error("This username is already taken. Please choose another."), {
        statusCode: 409,
        code: "USERNAME_TAKEN"
      });
    }

    const userRes = await client.query(
      `INSERT INTO admin_users (username, email, password_hash, role, status, is_first_login, tenant_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'tenant_admin', 'active', FALSE, $4, NOW(), NOW())
       RETURNING id, username, email, role, tenant_id`,
      [cleanUsername, inv.email, passwordHash, inv.tenant_id]
    );

    await client.query(
      "UPDATE tenant_invitations SET accepted_at = NOW() WHERE id = $1",
      [inv.id]
    );

    const tenantRes = await client.query(
      "UPDATE tenants SET status = 'active', updated_at = NOW() WHERE id = $1 RETURNING *",
      [inv.tenant_id]
    );

    return {
      tenant: tenantRes.rows[0],
      adminUser: userRes.rows[0]
    };
  });

  invalidateTenantCache();
  return outcome;
}

async function renewTenant(tenantId, { days = 30, amount = 0, note = "", actorUserId = null } = {}, deps = {}) {
  const dbModule = deps.db || db;
  const id = Number.parseInt(String(tenantId), 10);
  const daysAdded = Number.parseInt(String(days || 30), 10);
  const feeAmount = Number(amount || 0);

  if (!Number.isInteger(id) || id <= 1) {
    throw Object.assign(new Error("Valid non-root tenant ID is required."), { statusCode: 400 });
  }
  if (!Number.isInteger(daysAdded) || daysAdded < 1 || daysAdded > 3650) {
    throw Object.assign(new Error("Renewal days must be between 1 and 3650."), { statusCode: 400 });
  }
  if (!Number.isFinite(feeAmount) || feeAmount < 0) {
    throw Object.assign(new Error("Payment amount must be 0 or greater."), { statusCode: 400 });
  }

  const result = await dbModule.withTransaction(async (client) => {
    const found = await client.query("SELECT * FROM tenants WHERE id = $1 FOR UPDATE", [id]);
    const current = found.rows?.[0];
    if (!current) throw Object.assign(new Error("Tenant not found."), { statusCode: 404 });
    if (current.is_root) throw Object.assign(new Error("Root tenant does not expire."), { statusCode: 400 });

    const nextStatus = current.status === "pending_invite" ? "pending_invite" : "active";
    const updRes = await client.query(
      `UPDATE tenants
          SET expires_at = GREATEST(expires_at, NOW()) + ($2::text || ' days')::interval,
              status = $3,
              expiry_warned_at = NULL,
              updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [id, String(daysAdded), nextStatus]
    );

    const payRes = await client.query(
      `INSERT INTO tenant_subscription_payments (tenant_id, amount, days_added, note, created_by_user_id)
       VALUES ($1, $2::numeric, $3, $4, $5)
       RETURNING *`,
      [id, feeAmount.toFixed(2), daysAdded, String(note || "").trim().slice(0, 500) || null, actorUserId || null]
    );

    return { tenant: updRes.rows[0], payment: payRes.rows[0] };
  });

  invalidateTenantCache();
  return result;
}

async function setTenantStatus(tenantId, status, deps = {}) {
  const dbModule = deps.db || db;
  const id = Number.parseInt(String(tenantId), 10);
  const nextStatus = String(status || "").trim().toLowerCase();
  if (!Number.isInteger(id) || id <= 1) {
    throw Object.assign(new Error("Valid non-root tenant ID is required."), { statusCode: 400 });
  }
  if (!["active", "trial", "suspended"].includes(nextStatus)) {
    throw Object.assign(new Error("Status must be active, trial, or suspended."), { statusCode: 400 });
  }

  const res = await dbModule.query(
    "UPDATE tenants SET status = $2, updated_at = NOW() WHERE id = $1 AND is_root = FALSE RETURNING *",
    [id, nextStatus]
  );
  if (!res.rows?.length) {
    throw Object.assign(new Error("Tenant not found or cannot modify root tenant."), { statusCode: 404 });
  }
  invalidateTenantCache();
  return res.rows[0];
}

async function updateTenant(tenantId, input = {}, deps = {}) {
  const dbModule = deps.db || db;
  const id = Number.parseInt(String(tenantId), 10);
  if (!Number.isInteger(id) || id <= 1) {
    throw Object.assign(new Error("Valid non-root tenant ID is required."), { statusCode: 400 });
  }

  const found = await dbModule.query("SELECT * FROM tenants WHERE id = $1 AND is_root = FALSE LIMIT 1", [id]);
  const existing = found.rows?.[0];
  if (!existing) {
    throw Object.assign(new Error("Tenant not found or cannot modify root tenant."), { statusCode: 404 });
  }

  const planIdRaw = input.plan_id ?? input.planId;
  const planId = planIdRaw === undefined
    ? existing.plan_id
    : (planIdRaw === null || planIdRaw === "" ? null : Number.parseInt(String(planIdRaw), 10));
  if (planId !== null && (!Number.isInteger(planId) || planId < 1)) {
    throw Object.assign(new Error("Invalid SaaS plan ID."), { statusCode: 400 });
  }

  let matchedPlan = null;
  if (planId !== null && planId !== existing.plan_id && typeof dbModule.query === "function") {
    try {
      const pRes = await dbModule.query("SELECT * FROM saas_plans WHERE id = $1 LIMIT 1", [planId]);
      matchedPlan = pRes.rows?.[0] || null;
    } catch (_) {}
  }

  const name = input.name !== undefined ? String(input.name || "").trim().slice(0, 160) : existing.name;
  const customDomain = input.custom_domain !== undefined || input.customDomain !== undefined
    ? normalizeCustomDomain(input.custom_domain ?? input.customDomain)
    : existing.custom_domain;
  const planName = String(input.plan_name ?? input.planName ?? matchedPlan?.name ?? existing.plan_name ?? "Standard").trim().slice(0, 80) || "Standard";
  const monthlyFee = Number(input.monthly_fee ?? input.monthlyFee ?? matchedPlan?.monthly_price ?? existing.monthly_fee ?? 0);
  const maxCustomers = Number.parseInt(String(input.max_customers ?? input.maxCustomers ?? matchedPlan?.max_customers ?? existing.max_customers ?? 500), 10);
  const maxRouters = Number.parseInt(String(input.max_routers ?? input.maxRouters ?? matchedPlan?.max_routers ?? existing.max_routers ?? 5), 10);

  if (!name || name.length < 2) {
    throw Object.assign(new Error("ISP / Company Name is required."), { statusCode: 400 });
  }
  if (!Number.isFinite(monthlyFee) || monthlyFee < 0) {
    throw Object.assign(new Error("Monthly fee must be 0 or greater."), { statusCode: 400 });
  }
  if (!Number.isInteger(maxCustomers) || maxCustomers < 1 || maxCustomers > 1000000) {
    throw Object.assign(new Error("Max customers must be between 1 and 1,000,000."), { statusCode: 400 });
  }
  if (!Number.isInteger(maxRouters) || maxRouters < 1 || maxRouters > 500) {
    throw Object.assign(new Error("Max routers must be between 1 and 500."), { statusCode: 400 });
  }

  const res = await dbModule.query(
    `UPDATE tenants
        SET name = $2,
            custom_domain = $3,
            plan_id = $4,
            plan_name = $5,
            monthly_fee = $6::numeric,
            max_customers = $7,
            max_routers = $8,
            updated_at = NOW()
      WHERE id = $1 AND is_root = FALSE
      RETURNING *`,
    [id, name, customDomain, planId, planName, monthlyFee.toFixed(2), maxCustomers, maxRouters]
  );
  invalidateTenantCache();
  return res.rows[0];
}

async function listTenants(deps = {}) {
  const dbModule = deps.db || db;
  const res = await tenantContext.runUnscoped(() => dbModule.query(`
    SELECT t.*,
           COALESCE(c.cnt, 0)::int AS customer_count,
           COALESCE(r.cnt, 0)::int AS router_count,
           GREATEST(0, CEIL(EXTRACT(EPOCH FROM (t.expires_at - NOW())) / 86400.0))::int AS days_remaining
      FROM tenants t
      LEFT JOIN (SELECT tenant_id, COUNT(*) AS cnt FROM customers GROUP BY tenant_id) c ON c.tenant_id = t.id
      LEFT JOIN (SELECT tenant_id, COUNT(*) AS cnt FROM router_devices GROUP BY tenant_id) r ON r.tenant_id = t.id
     ORDER BY t.is_root DESC, t.created_at DESC, t.id DESC
  `));
  return res.rows || [];
}

async function getTenantWorkspaceStatus(tenantId, deps = {}) {
  const dbModule = deps.db || db;
  const id = Number(tenantId || 1);
  const [tenantRes, custRes, routerRes, pkgRes, settingsRes] = await Promise.all([
    dbModule.query("SELECT * FROM tenants WHERE id = $1 LIMIT 1", [id]),
    dbModule.query("SELECT COUNT(*)::int AS cnt FROM customers WHERE tenant_id = $1", [id]),
    dbModule.query("SELECT COUNT(*)::int AS cnt FROM router_devices WHERE tenant_id = $1", [id]),
    dbModule.query("SELECT COUNT(*)::int AS cnt FROM packages WHERE tenant_id = $1", [id]),
    id > 1
      ? dbModule.query("SELECT key, value FROM tenant_settings WHERE tenant_id = $1 AND key IN ('company_name','logo_url','support_phone','pgw_enabled')", [id])
      : dbModule.query("SELECT key, value FROM app_settings WHERE key IN ('company_name','logo_url','support_phone','pgw_enabled')")
  ]);

  const tenant = tenantRes.rows?.[0] || {
    id: 1,
    slug: "default",
    name: "FAZ NETWORK",
    is_root: true,
    status: "active",
    plan_name: "Root Enterprise",
    max_customers: 1000000,
    max_routers: 1000,
    expires_at: "2099-12-31T23:59:59Z"
  };

  const settingsMap = Object.fromEntries((settingsRes.rows || []).map((r) => [r.key, r.value]));
  const customersCount = Number(custRes.rows?.[0]?.cnt || 0);
  const routersCount = Number(routerRes.rows?.[0]?.cnt || 0);
  const packagesCount = Number(pkgRes.rows?.[0]?.cnt || 0);
  const daysRemaining = tenant.is_root
    ? null
    : Math.max(0, Math.ceil((new Date(tenant.expires_at).getTime() - Date.now()) / 86400000));

  return {
    tenantId: Number(tenant.id),
    slug: tenant.slug,
    name: tenant.name,
    isRoot: Boolean(tenant.is_root),
    status: tenant.status,
    planName: tenant.plan_name,
    expiresAt: tenant.expires_at,
    daysRemaining,
    quotas: {
      customers: { used: customersCount, max: Number(tenant.max_customers || 500) },
      routers: { used: routersCount, max: Number(tenant.max_routers || 5) }
    },
    checklist: {
      brandConfigured: Boolean(String(settingsMap.logo_url || "").trim() || String(settingsMap.support_phone || "").trim()),
      routerConfigured: routersCount > 0,
      packagesConfigured: packagesCount > 0,
      pgwConfigured: String(settingsMap.pgw_enabled || "").toLowerCase() === "true"
    }
  };
}

// Full tenant delete: subdomain + every tenant-scoped row + tenant users.
// Irreversible. Guarded by root super_admin route + typed slug confirmation.
// Runs unscoped (root ALS would otherwise rewrite tenant_id to 1) in ONE
// transaction: any failure rolls everything back, nothing half-deleted.
const APPEND_ONLY_TRIGGERS = [
  ["reseller_ledger_entries", "trg_reseller_ledger_no_update"],
  ["reseller_ledger_entries", "trg_reseller_ledger_append_only"],
  ["customer_wallet_ledger", "trg_customer_wallet_ledger_append_only"]
];

async function deleteTenant(tenantId, confirmSlug, deps = {}) {
  const dbModule = deps.db || db;
  const id = Number.parseInt(String(tenantId), 10);
  if (!Number.isInteger(id) || id <= 1) {
    throw Object.assign(new Error("Valid non-root tenant ID is required."), { statusCode: 400 });
  }
  return tenantContext.runUnscoped(async () => {
    const found = await dbModule.query(
      "SELECT id, slug, name, subdomain, is_root FROM tenants WHERE id = $1 LIMIT 1", [id]
    );
    const tenant = found.rows?.[0];
    if (!tenant || tenant.is_root) {
      throw Object.assign(new Error("Tenant not found or cannot delete root tenant."), { statusCode: 404 });
    }
    if (String(confirmSlug || "").trim().toLowerCase() !== String(tenant.slug).toLowerCase()) {
      throw Object.assign(new Error("Type the tenant slug exactly to confirm full deletion."), { statusCode: 400, code: "CONFIRM_SLUG_MISMATCH" });
    }

    const summary = await dbModule.withTransaction(async (client) => {
      // Append-only ledger triggers reject DELETE; disable only those named
      // triggers for this transaction, re-enable before commit.
      for (const [table, trigger] of APPEND_ONLY_TRIGGERS) {
        await client.query(
          `DO $$ BEGIN
             IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.${table}'::regclass AND tgname = '${trigger}') THEN
               EXECUTE 'ALTER TABLE public.${table} DISABLE TRIGGER ${trigger}';
             END IF;
           EXCEPTION WHEN undefined_table THEN NULL;
           END $$`
        );
      }

      const tablesRes = await client.query(
        `SELECT table_name FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name = 'tenant_id' AND table_name <> 'tenants'
          ORDER BY table_name ASC`
      );
      const tables = (tablesRes.rows || []).map((r) => r.table_name)
        .filter((name) => /^[a-z_][a-z0-9_]*$/.test(name));

      const deleted = {};
      let pending = [...tables];
      // FK order is unknown across ~90 tables: delete in passes, rolling
      // back to a savepoint on FK violations, until every table is cleared.
      for (let pass = 0; pass <= tables.length && pending.length; pass += 1) {
        const retry = [];
        let progress = false;
        for (const table of pending) {
          await client.query("SAVEPOINT tenant_delete_sp");
          try {
            const res = await client.query(`DELETE FROM public."${table}" WHERE tenant_id = $1`, [id]);
            await client.query("RELEASE SAVEPOINT tenant_delete_sp");
            deleted[table] = Number(res.rowCount || 0);
            progress = true;
          } catch (error) {
            await client.query("ROLLBACK TO SAVEPOINT tenant_delete_sp");
            await client.query("RELEASE SAVEPOINT tenant_delete_sp");
            if (error.code === "23503") { retry.push(table); continue; }
            throw error;
          }
        }
        pending = retry;
        if (!progress) break;
      }
      if (pending.length) {
        throw Object.assign(
          new Error("Tenant data could not be fully deleted (blocked tables: " + pending.join(", ") + "). Nothing was deleted."),
          { statusCode: 409, code: "TENANT_DELETE_BLOCKED" }
        );
      }

      // Sessions carry tenant/user in JSON, no tenant_id column.
      await client.query(
        "DELETE FROM session WHERE (sess->>'tenantId') = $1 OR (sess->'auth'->>'tenantId') = $1",
        [String(id)]
      ).catch(() => {});

      for (const [table, trigger] of APPEND_ONLY_TRIGGERS) {
        await client.query(
          `DO $$ BEGIN
             IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.${table}'::regclass AND tgname = '${trigger}') THEN
               EXECUTE 'ALTER TABLE public.${table} ENABLE TRIGGER ${trigger}';
             END IF;
           EXCEPTION WHEN undefined_table THEN NULL;
           END $$`
        );
      }

      const removed = await client.query(
        "DELETE FROM tenants WHERE id = $1 AND is_root = FALSE RETURNING id, slug, name, subdomain", [id]
      );
      if (!removed.rows?.length) {
        throw Object.assign(new Error("Tenant not found or cannot delete root tenant."), { statusCode: 404 });
      }
      return { tenant: removed.rows[0], deleted };
    });

    invalidateTenantCache();
    return summary;
  });
}

module.exports = {
  normalizeSlug,
  normalizeEmail,
  normalizeCustomDomain,
  createInvitationToken,
  hashToken,
  buildTenantInviteUrl,
  sendTenantInvitationEmail,
  createAndInviteTenant,
  resendTenantInvite,
  lookupInviteByToken,
  acceptTenantInvite,
  renewTenant,
  setTenantStatus,
  deleteTenant,
  updateTenant,
  listTenants,
  getTenantWorkspaceStatus
};

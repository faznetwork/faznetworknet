"use strict";

const db = require("../db");
const saasTenantService = require("./saasTenantService");

function cleanStr(v, max = 160) {
  return String(v ?? "").trim().slice(0, max);
}

function normalizePlanSlug(raw) {
  const slug = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(slug)) {
    throw Object.assign(
      new Error("Plan slug must be 3–64 lowercase letters, numbers, or hyphens."),
      { statusCode: 400, code: "INVALID_PLAN_SLUG" }
    );
  }
  return slug;
}

function normalizeFeatures(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => cleanStr(x, 120)).filter(Boolean).slice(0, 30);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((x) => cleanStr(x, 120)).filter(Boolean).slice(0, 30);
        }
      } catch (_) {}
    }
    return trimmed.split(/[\r\n,]+/).map((x) => cleanStr(x, 120)).filter(Boolean).slice(0, 30);
  }
  return [];
}

function validatePlanPayload(input = {}, { allowTrial = false } = {}) {
  const name = cleanStr(input.name, 120);
  if (!name || name.length < 2) {
    throw Object.assign(new Error("Plan name is required (at least 2 characters)."), { statusCode: 400 });
  }
  const slug = normalizePlanSlug(input.slug || name);
  const nameBn = cleanStr(input.name_bn ?? input.nameBn, 120) || null;
  const minCustomers = Number.parseInt(String(input.min_customers ?? input.minCustomers ?? 0), 10);
  const isCustom = Boolean(input.is_custom ?? input.isCustom ?? false);
  const isTrial = Boolean(input.is_trial ?? input.isTrial ?? false);
  if (isTrial && !allowTrial) {
    throw Object.assign(new Error("Trial plans are no longer supported."), { statusCode: 400, code: "TRIAL_PLAN_DISABLED" });
  }
  const rawMax = input.max_customers ?? input.maxCustomers;
  const maxCustomers = (rawMax === null || rawMax === undefined || rawMax === "" || isCustom && Number(rawMax) <= 0)
    ? null
    : Number.parseInt(String(rawMax), 10);
  const maxRouters = Number.parseInt(String(input.max_routers ?? input.maxRouters ?? 5), 10);
  const monthlyPrice = Number(input.monthly_price ?? input.monthlyPrice ?? 0);
  const validityDays = Number.parseInt(String(input.validity_days ?? input.validityDays ?? 30), 10);
  const sortOrder = Number.parseInt(String(input.sort_order ?? input.sortOrder ?? 0), 10);
  const isActive = input.is_active === undefined && input.isActive === undefined
    ? true
    : Boolean(input.is_active ?? input.isActive);
  const features = normalizeFeatures(input.features_json ?? input.featuresJson ?? input.features);

  if (!Number.isInteger(minCustomers) || minCustomers < 0 || minCustomers > 1000000) {
    throw Object.assign(new Error("Min customers must be 0 or greater."), { statusCode: 400 });
  }
  if (maxCustomers !== null && (!Number.isInteger(maxCustomers) || maxCustomers < 1 || maxCustomers > 1000000)) {
    throw Object.assign(new Error("Max customers must be between 1 and 1,000,000 (or blank for unlimited/custom)."), { statusCode: 400 });
  }
  if (maxCustomers !== null && maxCustomers < minCustomers) {
    throw Object.assign(new Error("Max customers cannot be less than Min customers."), { statusCode: 400 });
  }
  if (!Number.isInteger(maxRouters) || maxRouters < 1 || maxRouters > 500) {
    throw Object.assign(new Error("Max routers must be between 1 and 500."), { statusCode: 400 });
  }
  if (!Number.isFinite(monthlyPrice) || monthlyPrice < 0) {
    throw Object.assign(new Error("Monthly price must be 0 or greater."), { statusCode: 400 });
  }
  if (!Number.isInteger(validityDays) || validityDays < 1 || validityDays > 3650) {
    throw Object.assign(new Error("Validity days must be between 1 and 3650."), { statusCode: 400 });
  }

  return {
    slug,
    name,
    nameBn,
    minCustomers,
    maxCustomers,
    maxRouters,
    monthlyPrice: Number(monthlyPrice.toFixed(2)),
    validityDays,
    isTrial,
    isCustom,
    features,
    sortOrder: Number.isInteger(sortOrder) ? sortOrder : 0,
    isActive
  };
}

async function listPlans({ includeInactive = false } = {}, deps = {}) {
  const dbModule = deps.db || db;
  const where = includeInactive
    ? ""
    : "WHERE is_active = TRUE AND (is_trial = FALSE OR (slug = 'trial-7d' AND COALESCE(max_customers, 999999) <= 10 AND validity_days <= 7))";
  const res = await dbModule.query(
    `SELECT * FROM saas_plans ${where} ORDER BY sort_order ASC, id ASC`
  );
  return res.rows || [];
}

async function getPlanById(id, deps = {}) {
  const dbModule = deps.db || db;
  const planId = Number.parseInt(String(id), 10);
  if (!Number.isInteger(planId) || planId < 1) return null;
  const res = await dbModule.query("SELECT * FROM saas_plans WHERE id = $1 LIMIT 1", [planId]);
  return res.rows?.[0] || null;
}

async function createPlan(input = {}, deps = {}) {
  const dbModule = deps.db || db;
  const p = validatePlanPayload(input);
  const res = await dbModule.query(
    `INSERT INTO saas_plans
       (slug, name, name_bn, min_customers, max_customers, max_routers, monthly_price, validity_days, is_trial, is_custom, features_json, sort_order, is_active, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::numeric,$8,$9,$10,$11::jsonb,$12,$13,NOW(),NOW())
     RETURNING *`,
    [
      p.slug,
      p.name,
      p.nameBn,
      p.minCustomers,
      p.maxCustomers,
      p.maxRouters,
      p.monthlyPrice.toFixed(2),
      p.validityDays,
      p.isTrial,
      p.isCustom,
      JSON.stringify(p.features),
      p.sortOrder,
      p.isActive
    ]
  );
  return res.rows[0];
}

async function updatePlan(id, input = {}, deps = {}) {
  const dbModule = deps.db || db;
  const planId = Number.parseInt(String(id), 10);
  if (!Number.isInteger(planId) || planId < 1) {
    throw Object.assign(new Error("Invalid SaaS plan ID."), { statusCode: 400 });
  }
  const existing = await getPlanById(planId, deps);
  if (!existing) {
    throw Object.assign(new Error("SaaS plan not found."), { statusCode: 404 });
  }
  const p = validatePlanPayload(input, { allowTrial: Boolean(existing.is_trial) });
  // Never clear is_trial on historical trial plan rows.
  const effectiveIsTrial = Boolean(existing.is_trial);
  if (effectiveIsTrial && existing.slug !== "trial-7d" && p.isActive) {
    throw Object.assign(new Error("Legacy trial plans cannot be reactivated."), { statusCode: 400, code: "TRIAL_PLAN_DISABLED" });
  }
  const res = await dbModule.query(
    `UPDATE saas_plans
        SET slug = $2,
            name = $3,
            name_bn = $4,
            min_customers = $5,
            max_customers = $6,
            max_routers = $7,
            monthly_price = $8::numeric,
            validity_days = $9,
            is_trial = $10,
            is_custom = $11,
            features_json = $12::jsonb,
            sort_order = $13,
            is_active = $14,
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [
      planId,
      p.slug,
      p.name,
      p.nameBn,
      p.minCustomers,
      p.maxCustomers,
      p.maxRouters,
      p.monthlyPrice.toFixed(2),
      p.validityDays,
      effectiveIsTrial,
      p.isCustom,
      JSON.stringify(p.features),
      p.sortOrder,
      p.isActive
    ]
  );
  if (!res.rows?.length) {
    throw Object.assign(new Error("SaaS plan not found."), { statusCode: 404 });
  }
  return res.rows[0];
}

async function deletePlan(id, deps = {}) {
  const dbModule = deps.db || db;
  const planId = Number.parseInt(String(id), 10);
  if (!Number.isInteger(planId) || planId < 1) {
    throw Object.assign(new Error("Invalid SaaS plan ID."), { statusCode: 400 });
  }
  const res = await dbModule.query("DELETE FROM saas_plans WHERE id = $1 RETURNING id, slug, name", [planId]);
  if (!res.rows?.length) {
    throw Object.assign(new Error("SaaS plan not found."), { statusCode: 404 });
  }
  return res.rows[0];
}

async function checkSlugAvailability(rawSlug, deps = {}) {
  const dbModule = deps.db || db;
  const slug = saasTenantService.normalizeSlug(rawSlug);
  const [tenantRes, reqRes] = await Promise.all([
    dbModule.query("SELECT id FROM tenants WHERE LOWER(slug) = LOWER($1) OR LOWER(subdomain) = LOWER($1) LIMIT 1", [slug]),
    dbModule.query("SELECT id FROM saas_signup_requests WHERE LOWER(desired_slug) = LOWER($1) AND status = 'pending' LIMIT 1", [slug])
  ]);
  const available = !tenantRes.rows?.length && !reqRes.rows?.length;
  return { slug, available };
}

async function createSignupRequest(input = {}, deps = {}) {
  const dbModule = deps.db || db;
  const ispName = cleanStr(input.isp_name ?? input.ispName, 160);
  const ownerName = cleanStr(input.owner_name ?? input.ownerName, 160);
  const ownerEmail = saasTenantService.normalizeEmail(input.owner_email ?? input.ownerEmail);
  const ownerPhone = cleanStr(input.owner_phone ?? input.ownerPhone, 40) || null;
  const notes = cleanStr(input.notes, 1000) || null;
  const planIdRaw = input.plan_id ?? input.planId;
  const planId = planIdRaw ? Number.parseInt(String(planIdRaw), 10) : null;

  if (!ispName || ispName.length < 2) {
    throw Object.assign(new Error("ISP / Company Name is required."), { statusCode: 400 });
  }
  if (!ownerName || ownerName.length < 2) {
    throw Object.assign(new Error("Owner Name is required."), { statusCode: 400 });
  }

  const rawSlug = cleanStr(input.desired_slug ?? input.desiredSlug, 50);
  const { slug, available } = rawSlug
    ? await checkSlugAvailability(rawSlug, deps)
    : await checkSlugAvailability(saasTenantService.generateInternalSlug(ispName), deps);
  if (!available) {
    throw Object.assign(new Error(`Workspace identifier "${slug}" is already taken or has a pending request.`), {
      statusCode: 409,
      code: "SLUG_TAKEN"
    });
  }

  let validPlanId = null;
  if (planId && Number.isInteger(planId) && planId > 0) {
    const plan = await getPlanById(planId, deps);
    if (!plan || !plan.is_active) {
      throw Object.assign(new Error("Selected SaaS plan is not available."), { statusCode: 400 });
    }
    if (plan.is_trial) {
      const validTrial = plan.slug === "trial-7d" && Number(plan.max_customers || 0) <= 10 && Number(plan.validity_days || 0) <= 7;
      if (!validTrial) {
        throw Object.assign(new Error("Selected SaaS trial plan is not available."), { statusCode: 400, code: "TRIAL_PLAN_DISABLED" });
      }
      const existingTenantRes = await dbModule.query(
        "SELECT id FROM tenants WHERE LOWER(owner_email) = LOWER($1) LIMIT 1",
        [ownerEmail]
      );
      if (existingTenantRes.rows?.length) {
        throw Object.assign(new Error("An ISP workspace already exists for this email. Trial is for new workspaces only."), { statusCode: 409, code: "TRIAL_ALREADY_USED" });
      }
      const priorTrialReq = await dbModule.query(
        `SELECT r.id
           FROM saas_signup_requests r
           JOIN saas_plans p ON p.id = r.plan_id
          WHERE p.is_trial = TRUE
            AND (LOWER(r.owner_email) = LOWER($1) OR ($2 <> '' AND r.owner_phone = $2))
          LIMIT 1`,
        [ownerEmail, ownerPhone || ""]
      );
      if (priorTrialReq.rows?.length) {
        throw Object.assign(new Error("A trial request already exists for this email or phone."), { statusCode: 409, code: "TRIAL_ALREADY_USED" });
      }
    }
    validPlanId = plan.id;
  }

  const res = await dbModule.query(
    `INSERT INTO saas_signup_requests
       (isp_name, desired_slug, owner_name, owner_email, owner_phone, plan_id, status, notes, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,NOW(),NOW())
     RETURNING *`,
    [ispName, slug, ownerName, ownerEmail, ownerPhone, validPlanId, notes]
  );
  return res.rows[0];
}

async function listSignupRequests({ status = "all" } = {}, deps = {}) {
  const dbModule = deps.db || db;
  const params = [];
  let where = "";
  if (status && status !== "all" && ["pending", "approved", "rejected"].includes(String(status).toLowerCase())) {
    params.push(String(status).toLowerCase());
    where = "WHERE r.status = $1";
  }
  const res = await dbModule.query(
    `SELECT r.*,
            p.name AS plan_name,
            p.monthly_price AS plan_monthly_price,
            p.max_customers AS plan_max_customers,
            p.max_routers AS plan_max_routers,
            p.validity_days AS plan_validity_days,
            p.is_trial AS plan_is_trial,
            p.is_custom AS plan_is_custom
       FROM saas_signup_requests r
       LEFT JOIN saas_plans p ON p.id = r.plan_id
       ${where}
      ORDER BY (r.status = 'pending') DESC, r.created_at DESC, r.id DESC
      LIMIT 200`,
    params
  );
  return res.rows || [];
}

async function approveSignupRequest(requestId, { actorUserId = null, req = null, overrides = {} } = {}, deps = {}) {
  const dbModule = deps.db || db;
  const tenantSvc = deps.saasTenantService || saasTenantService;
  const id = Number.parseInt(String(requestId), 10);
  if (!Number.isInteger(id) || id < 1) {
    throw Object.assign(new Error("Invalid signup request ID."), { statusCode: 400 });
  }

  const found = await dbModule.query(
    `SELECT r.*, p.slug AS plan_slug, p.name AS plan_name, p.monthly_price AS plan_monthly_price,
            p.max_customers AS plan_max_customers, p.max_routers AS plan_max_routers,
            p.validity_days AS plan_validity_days, p.is_trial AS plan_is_trial
       FROM saas_signup_requests r
       LEFT JOIN saas_plans p ON p.id = r.plan_id
      WHERE r.id = $1 LIMIT 1`,
    [id]
  );
  const reqRow = found.rows?.[0];
  if (!reqRow) {
    throw Object.assign(new Error("Signup request not found."), { statusCode: 404 });
  }
  if (reqRow.status !== "pending") {
    throw Object.assign(new Error(`Signup request is already ${reqRow.status}.`), { statusCode: 409 });
  }
  let overridePlan = null;
  if (overrides.plan_id !== undefined && overrides.plan_id !== null && overrides.plan_id !== "") {
    overridePlan = await getPlanById(overrides.plan_id, deps);
    if (!overridePlan || !overridePlan.is_active || (overridePlan.is_trial && overridePlan.slug !== "trial-7d")) {
      throw Object.assign(new Error("Selected override SaaS plan is not available."), { statusCode: 400 });
    }
  } else if (reqRow.plan_is_trial && reqRow.plan_slug !== "trial-7d") {
    throw Object.assign(new Error("Legacy trial plans are no longer available. Select a paid plan or trial-7d before approving."), {
      statusCode: 400,
      code: "TRIAL_PLAN_DISABLED"
    });
  }

  const isTrialApproval = overridePlan ? Boolean(overridePlan.is_trial) : Boolean(reqRow.plan_is_trial);
  const created = await tenantSvc.createAndInviteTenant(
    {
      name: overrides.name || reqRow.isp_name,
      slug: overrides.slug || reqRow.desired_slug,
      owner_email: overrides.owner_email || reqRow.owner_email,
      plan_id: overrides.plan_id ?? reqRow.plan_id ?? null,
      plan_name: isTrialApproval ? "7-Day Free Trial" : (overrides.plan_name || overridePlan?.name || reqRow.plan_name || "Standard"),
      monthly_fee: isTrialApproval ? 0 : (overrides.monthly_fee ?? overridePlan?.monthly_price ?? reqRow.plan_monthly_price ?? 0),
      max_customers: isTrialApproval ? 10 : (overrides.max_customers ?? overridePlan?.max_customers ?? reqRow.plan_max_customers ?? 500),
      max_routers: isTrialApproval ? 1 : (overrides.max_routers ?? overridePlan?.max_routers ?? reqRow.plan_max_routers ?? 5),
      validity_days: isTrialApproval ? 7 : (overrides.validity_days ?? overridePlan?.validity_days ?? reqRow.plan_validity_days ?? 30),
      status: isTrialApproval ? "trial" : undefined
    },
    req,
    deps
  );

  const upd = await dbModule.query(
    `UPDATE saas_signup_requests
        SET status = 'approved',
            tenant_id = $2,
            reviewed_by_user_id = $3,
            reviewed_at = NOW(),
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [id, created.tenant.id, actorUserId]
  );

  return {
    request: upd.rows[0],
    ...created
  };
}

async function rejectSignupRequest(requestId, { actorUserId = null, notes = "" } = {}, deps = {}) {
  const dbModule = deps.db || db;
  const id = Number.parseInt(String(requestId), 10);
  if (!Number.isInteger(id) || id < 1) {
    throw Object.assign(new Error("Invalid signup request ID."), { statusCode: 400 });
  }
  const cleanNotes = cleanStr(notes, 1000) || null;
  const res = await dbModule.query(
    `UPDATE saas_signup_requests
        SET status = 'rejected',
            notes = COALESCE($2, notes),
            reviewed_by_user_id = $3,
            reviewed_at = NOW(),
            updated_at = NOW()
      WHERE id = $1 AND status = 'pending'
      RETURNING *`,
    [id, cleanNotes, actorUserId]
  );
  if (!res.rows?.length) {
    throw Object.assign(new Error("Pending signup request not found."), { statusCode: 404 });
  }
  return res.rows[0];
}

module.exports = {
  normalizePlanSlug,
  normalizeFeatures,
  validatePlanPayload,
  listPlans,
  getPlanById,
  createPlan,
  updatePlan,
  deletePlan,
  checkSlugAvailability,
  createSignupRequest,
  listSignupRequests,
  approveSignupRequest,
  rejectSignupRequest
};

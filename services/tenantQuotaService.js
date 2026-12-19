"use strict";

const db = require("../db");
const tenantContext = require("./tenantContext");

async function checkTenantQuota(resource, options = {}) {
  const dbModule = options.db || db;
  const tenantId = Number(options.tenantId || tenantContext.getTenantId());
  if (!Number.isSafeInteger(tenantId) || tenantId <= 1) {
    return { allowed: true, tenantId: 1, isRoot: true };
  }

  const tenantRes = await dbModule.query(
    "SELECT id, is_root, status, max_customers, max_routers, expires_at FROM tenants WHERE id = $1 LIMIT 1",
    [tenantId]
  );
  const tenant = tenantRes.rows?.[0];
  if (!tenant || tenant.is_root) {
    return { allowed: true, tenantId, isRoot: true };
  }

  if (resource === "customers") {
    const countRes = await dbModule.query(
      "SELECT COUNT(*)::int AS total FROM customers WHERE tenant_id = $1",
      [tenantId]
    );
    const current = Number(countRes.rows?.[0]?.total || 0);
    const limit = tenant.max_customers != null ? Math.max(0, Number(tenant.max_customers)) : 500;
    if (current >= limit) {
      return {
        allowed: false,
        code: "TENANT_CUSTOMER_QUOTA_EXCEEDED",
        current,
        limit,
        message: `Customer limit reached (${current}/${limit}). Contact your platform administrator to upgrade your plan.`
      };
    }
    return { allowed: true, current, limit };
  }

  if (resource === "routers") {
    const countRes = await dbModule.query(
      "SELECT COUNT(*)::int AS total FROM router_devices WHERE tenant_id = $1",
      [tenantId]
    );
    const current = Number(countRes.rows?.[0]?.total || 0);
    const limit = tenant.max_routers != null ? Math.max(0, Number(tenant.max_routers)) : 5;
    if (current >= limit) {
      return {
        allowed: false,
        code: "TENANT_ROUTER_QUOTA_EXCEEDED",
        current,
        limit,
        message: `Router limit reached (${current}/${limit}). Contact your platform administrator to upgrade your plan.`
      };
    }
    return { allowed: true, current, limit };
  }

  return { allowed: true };
}

module.exports = { checkTenantQuota };

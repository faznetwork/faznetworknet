"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");

const storage = new AsyncLocalStorage();

function invalidTenantError(message, code = "INVALID_TENANT_ID", statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function parseValidTenantId(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id >= 1 ? id : null;
}

function getTenantStore() {
  return storage.getStore();
}

function getTenantContext() {
  return storage.getStore() || null;
}

function getTenantId() {
  const ctx = storage.getStore();
  if (!ctx) return 1;
  if (ctx.unscoped === true) return parseValidTenantId(ctx.tenantId);
  const id = parseValidTenantId(ctx.tenantId);
  if (!id) throw invalidTenantError("Active tenant context has an invalid tenant_id.", "INVALID_TENANT_ID", 500);
  return id;
}

function getCurrentTenantId() {
  return getTenantId();
}

function requireTenantId() {
  const ctx = storage.getStore();
  if (!ctx || ctx.unscoped === true) {
    throw invalidTenantError("Active tenant context is required.", "TENANT_CONTEXT_REQUIRED", 500);
  }
  const id = parseValidTenantId(ctx.tenantId);
  if (!id) throw invalidTenantError("Active tenant context has an invalid tenant_id.", "INVALID_TENANT_ID", 500);
  return id;
}

function isRootTenant() {
  const ctx = storage.getStore();
  if (!ctx) return true;
  if (ctx.unscoped === true) return false;
  const id = parseValidTenantId(ctx.tenantId);
  if (!id) return false;
  return ctx.isRoot === true || id === 1;
}

function runWithTenant(context, fn) {
  const raw = typeof context === "number" || typeof context === "string"
    ? { tenantId: context }
    : context;
  const tenantId = parseValidTenantId(raw?.tenantId);
  if (!tenantId) {
    throw invalidTenantError("Invalid tenant_id for tenant context: must be a positive integer.", "INVALID_TENANT_ID", 400);
  }
  const normalized = {
    tenantId,
    isRoot: raw?.isRoot === true || tenantId === 1,
    slug: String(raw?.slug || (tenantId === 1 ? "default" : `tenant-${tenantId}`)),
    tenant: raw?.tenant || null,
    unscoped: Boolean(raw?.unscoped)
  };
  return storage.run(normalized, fn);
}

function runUnscoped(fn) {
  const current = storage.getStore();
  const base = current
    ? { ...current, unscoped: true }
    : { tenantId: null, isRoot: false, slug: "system", tenant: null, unscoped: true };
  return storage.run(base, fn);
}

async function forEachActiveTenant(fn, deps = {}) {
  const dbModule = deps.db || require("../db");
  let tenantRows = [];
  try {
    const res = await runUnscoped(() =>
      dbModule.query("SELECT id, slug, name, is_root FROM tenants WHERE status IN ('active', 'trial') ORDER BY id ASC")
    );
    tenantRows = Array.isArray(res?.rows) && res.rows.length
      ? res.rows
      : [{ id: 1, slug: "default", name: "Root", is_root: true }];
  } catch (err) {
    if (err?.code === "42P01") {
      tenantRows = [{ id: 1, slug: "default", name: "Root", is_root: true }];
    } else {
      throw err;
    }
  }
  const results = [];
  for (const tenant of tenantRows) {
    const tenantId = parseValidTenantId(tenant?.id);
    if (!tenantId) continue;
    try {
      const value = await runWithTenant(
        { tenantId, isRoot: Boolean(tenant.is_root || tenantId === 1), slug: tenant.slug || "default", tenant },
        () => fn(tenantId, tenant)
      );
      results.push({ tenantId, ok: true, value });
    } catch (err) {
      results.push({ tenantId, ok: false, error: err?.message || String(err) });
    }
  }
  return results;
}

module.exports = {
  parseValidTenantId,
  getTenantStore,
  getTenantContext,
  getTenantId,
  getCurrentTenantId,
  requireTenantId,
  isRootTenant,
  runWithTenant,
  run: runWithTenant,
  runUnscoped,
  forEachActiveTenant
};

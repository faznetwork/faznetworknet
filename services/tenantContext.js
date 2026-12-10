"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");

const storage = new AsyncLocalStorage();

const DEFAULT_CONTEXT = Object.freeze({
  tenantId: 1,
  isRoot: true,
  slug: "default",
  tenant: null
});

function getTenantStore() {
  return storage.getStore();
}

function getTenantContext() {
  return storage.getStore() || DEFAULT_CONTEXT;
}

function getTenantId() {
  const ctx = storage.getStore();
  const id = Number(ctx?.tenantId);
  return Number.isSafeInteger(id) && id >= 1 ? id : 1;
}

function getCurrentTenantId() {
  return getTenantId();
}

function isRootTenant() {
  const ctx = storage.getStore();
  if (!ctx) return true;
  return ctx.isRoot === true || Number(ctx.tenantId) === 1;
}

function runWithTenant(context, fn) {
  const raw = typeof context === "number" ? { tenantId: context, isRoot: context === 1 } : context;
  const tenantId = Number(raw?.tenantId);
  const normalized = {
    tenantId: Number.isSafeInteger(tenantId) && tenantId >= 1 ? tenantId : 1,
    isRoot: raw?.isRoot === true || !(Number.isSafeInteger(tenantId) && tenantId > 1),
    slug: String(raw?.slug || "default"),
    tenant: raw?.tenant || null,
    unscoped: Boolean(raw?.unscoped)
  };
  return storage.run(normalized, fn);
}

function runUnscoped(fn) {
  const current = storage.getStore() || DEFAULT_CONTEXT;
  return storage.run({ ...current, unscoped: true }, fn);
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
  } catch (_) {
    tenantRows = [{ id: 1, slug: "default", name: "Root", is_root: true }];
  }
  const results = [];
  for (const tenant of tenantRows) {
    const tenantId = Number(tenant.id || 1);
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
  getTenantStore,
  getTenantContext,
  getTenantId,
  getCurrentTenantId,
  isRootTenant,
  runWithTenant,
  run: runWithTenant,
  runUnscoped,
  forEachActiveTenant,
  DEFAULT_CONTEXT
};

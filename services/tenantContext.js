"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");

const storage = new AsyncLocalStorage();

const DEFAULT_CONTEXT = Object.freeze({
  tenantId: 1,
  isRoot: true,
  slug: "default",
  tenant: null
});

function getTenantContext() {
  return storage.getStore() || DEFAULT_CONTEXT;
}

function getTenantId() {
  const ctx = storage.getStore();
  const id = Number(ctx?.tenantId);
  return Number.isSafeInteger(id) && id >= 1 ? id : 1;
}

function isRootTenant() {
  const ctx = storage.getStore();
  if (!ctx) return true;
  return ctx.isRoot === true || Number(ctx.tenantId) === 1;
}

function runWithTenant(context, fn) {
  const tenantId = Number(context?.tenantId);
  const normalized = {
    tenantId: Number.isSafeInteger(tenantId) && tenantId >= 1 ? tenantId : 1,
    isRoot: context?.isRoot === true || !(Number.isSafeInteger(tenantId) && tenantId > 1),
    slug: String(context?.slug || "default"),
    tenant: context?.tenant || null
  };
  return storage.run(normalized, fn);
}

module.exports = {
  getTenantContext,
  getTenantId,
  isRootTenant,
  runWithTenant,
  DEFAULT_CONTEXT
};

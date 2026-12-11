"use strict";

// P2-26: generalSettings must surface real router failures instead of
// silently returning an empty router on tenant > 1. Only
// ROUTER_NOT_CONFIGURED is a soft empty-router result.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const tenantContext = require("../services/tenantContext");

function loadController(resolveActiveRouter) {
  const resolved = path.resolve(__dirname, "../controllers/settingsController.js");
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "../services/mikrotikService") {
      return { resolveActiveRouter };
    }
    if (request === "../db") {
      return { query: async () => ({ rows: [] }) };
    }
    return original.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = original;
  }
}

function responseRecorder() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
    set() { return this; }
  };
}

test("generalSettings surfaces a real router failure on tenant 2 instead of an empty router", async () => {
  const controller = loadController(async () => {
    throw Object.assign(new Error("Router database is unavailable."), { code: "DB_TIMEOUT", statusCode: 503 });
  });
  const res = responseRecorder();
  await tenantContext.runWithTenant(2, () => controller.generalSettings({ query: {} }, res));
  assert.equal(res.statusCode, 503, "a DB failure must not be swallowed into an empty router");
  assert.equal(res.payload.success, false);
});

test("generalSettings still returns an empty router when no router is configured", async () => {
  const controller = loadController(async () => {
    throw Object.assign(new Error("No router configured."), { code: "ROUTER_NOT_CONFIGURED", statusCode: 503 });
  });
  const res = responseRecorder();
  await tenantContext.runWithTenant(2, () => controller.generalSettings({ query: {} }, res));
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.settings.router.id, null);
});

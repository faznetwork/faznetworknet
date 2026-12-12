// test/brandUploadSave.test.js — Save never wipes a stored /api brand URL on an empty
// field while the bytes exist; avatar upload updates its text input; the sidebar logo
// updates live after upload. Controller tests use an in-memory DB stand-in (real DB
// behavior is proven by the live E2E run, not by these unit tests).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const settingsController = require("../controllers/settingsController");
const db = require("../db");

function mockRes() {
  return {
    statusCode: 200, payload: null, headers: {},
    status(code) { this.statusCode = code; return this; },
    set() { return this; },
    json(payload) { this.payload = payload; return this; },
  };
}

// In-memory stand-in for app_settings + brand_assets.
function installMock({ settings = {}, assets = new Set() } = {}) {
  const original = db.query;
  const seen = [];
  const map = new Map(Object.entries(settings));
  const answer = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.startsWith("SELECT value FROM app_settings WHERE key=")) {
      return { rows: map.has(params[0]) ? [{ value: map.get(params[0]) }] : [] };
    }
    if (sql.startsWith("SELECT 1 FROM brand_assets WHERE tenant_id=")) {
      return { rows: assets.has(params[1]) ? [{ "?column?": 1 }] : [] };
    }
    if (sql.startsWith("INSERT INTO app_settings")) {
      map.set(params[0], params[1]);
      return { rows: [] };
    }
    if (sql.startsWith("SELECT key,value FROM app_settings")) {
      return { rows: [...map.entries()].map(([key, value]) => ({ key, value })) };
    }
    if (sql.startsWith("SELECT portal_logo_url FROM hotspot_portal_settings")) {
      return { rows: [] };
    }
    throw new Error("Unexpected settings query: " + sql);
  };
  db.query = answer;
  return { original, seen, map, assets, restore() { db.query = original; } };
}

test("Save with an empty logo_url keeps the stored /api URL while the bytes exist", async () => {
  const installed = installMock({
    settings: { company_name: "FAZ NETWORK", logo_url: "/api/brand-media/logo" },
    assets: new Set(["logo"]),
  });
  try {
    const res = mockRes();
    await settingsController.updateSettings({ body: { company_name: "FAZ NETWORK", logo_url: "" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(installed.map.get("logo_url"), "/api/brand-media/logo", "empty Save must not wipe the stored brand URL");
    assert.ok(!res.payload.updatedKeys.includes("logo_url"), "logo_url must not be in updatedKeys");
    assert.match(res.payload.message, /Kept the saved brand image/);
  } finally { installed.restore(); }
});

test("Save with an empty logo_url clears it when no brand bytes exist", async () => {
  const installed = installMock({
    settings: { company_name: "FAZ NETWORK", logo_url: "/api/brand-media/logo" },
    assets: new Set(),
  });
  try {
    const res = mockRes();
    await settingsController.updateSettings({ body: { company_name: "FAZ NETWORK", logo_url: "" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(installed.map.get("logo_url"), "", "no bytes: an empty Save may clear a dead URL");
  } finally { installed.restore(); }
});

test("Save with a new logo_url still stores it", async () => {
  const installed = installMock({ settings: { company_name: "FAZ NETWORK", logo_url: "" }, assets: new Set() });
  try {
    const res = mockRes();
    await settingsController.updateSettings({ body: { company_name: "FAZ NETWORK", logo_url: "/api/brand-media/logo" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(installed.map.get("logo_url"), "/api/brand-media/logo");
    assert.ok(res.payload.updatedKeys.includes("logo_url"));
  } finally { installed.restore(); }
});

test("A payload of only an empty guarded logo_url succeeds instead of erroring", async () => {
  const installed = installMock({
    settings: { company_name: "FAZ NETWORK", logo_url: "/api/brand-media/logo" },
    assets: new Set(["logo"]),
  });
  try {
    const res = mockRes();
    await settingsController.updateSettings({ body: { logo_url: "" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(installed.map.get("logo_url"), "/api/brand-media/logo");
  } finally { installed.restore(); }
});

test("Admin Brand & Identity form wires the avatar URL field and the sidebar live update", () => {
  const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.ok(admin.includes('id="setAvatarUrl"'), "avatar URL text input must exist");
  assert.ok(admin.includes("setAvatarUrl:s.admin_avatar_url"), "settings load must populate the avatar URL field");
  assert.ok(admin.includes("kind==='avatar'?'setAvatarUrl'"), "avatar upload must update its text input");
  assert.ok(admin.includes("admin_avatar_url:document.getElementById('setAvatarUrl').value"), "Save must send admin_avatar_url");
  assert.ok(admin.includes("document.querySelector('.sidebar-header .brand-lockup')"), "logo upload must update the sidebar brand header live");
  assert.ok(admin.includes("brandSpan.prepend(img)"), "sidebar logo img must be created when none exists yet");
});

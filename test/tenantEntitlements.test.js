"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ent = require("../services/tenantEntitlementService");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("safe defaults: missing/empty/display-only features = all enabled", () => {
  for (const fj of [null, undefined, [], {}, ["PPPoE & Hotspot Billing", "OLT & ONT Management", "WhatsApp, SMS & Resend Email Alerts"]]) {
    assert.deepEqual(ent.resolveEntitlements({ featuresJson: fj }),
      { olt: true, whatsapp: true, accounting: true, fup: true, api: true });
  }
});

test("explicit false locks only that feature (object + array forms)", () => {
  assert.equal(ent.resolveEntitlements({ featuresJson: { olt: false } }).olt, false);
  assert.equal(ent.resolveEntitlements({ featuresJson: { entitlements: { fup: "off" } } }).fup, false);
  const a = ent.resolveEntitlements({ featuresJson: ["olt=false", "!api", "whatsapp:off", "accounting=true"] });
  assert.deepEqual(a, { olt: false, whatsapp: false, accounting: true, fup: true, api: false });
});

test("root always full access even if plan disables", async () => {
  assert.deepEqual(ent.resolveEntitlements({ isRoot: true, featuresJson: { olt: false } }).olt, true);
  const r = await ent.getEntitlements({ tenantId: 1 });
  assert.equal(r.isRoot, true);
  assert.ok(Object.values(r.features).every(Boolean));
});

test("locked tenant via DB row; unknown tenant and DB error fail open", async () => {
  ent.invalidateEntitlements();
  const dbLocked = { query: async () => ({ rows: [{ id: 7, is_root: false, max_customers: 120, max_routers: 3, plan_slug: "tier", features_json: { accounting: false } }] }) };
  const locked = await ent.getEntitlements({ tenantId: 7, db: dbLocked });
  assert.equal(locked.features.accounting, false);
  assert.equal(locked.features.olt, true);
  assert.equal(locked.quotas.maxCustomers, 120);

  const dbNone = { query: async () => ({ rows: [] }) };
  assert.ok(Object.values((await ent.getEntitlements({ tenantId: 8, db: dbNone })).features).every(Boolean));

  const dbErr = { query: async () => { throw new Error("down"); } };
  assert.ok(Object.values((await ent.getEntitlements({ tenantId: 9, db: dbErr })).features).every(Boolean));
  ent.invalidateEntitlements();
});

test("requireFeature middleware: locked 403 upgrade, enabled passes", async () => {
  // Seed cache through getEntitlements with mock DB, then guard reads cache.
  const dbLocked = { query: async () => ({ rows: [{ id: 11, is_root: false, features_json: ["olt=false"] }] }) };
  // Guard uses ambient tenant context (root in tests = pass); verify shape via hasFeature cache path instead:
  await ent.getEntitlements({ tenantId: 11, db: dbLocked });
  assert.equal(await ent.hasFeature("olt", { tenantId: 11 }), false);
  assert.equal(await ent.hasFeature("fup", { tenantId: 11 }), true);
  ent.invalidateEntitlements();

  const tenantContext = require("../services/tenantContext");
  let statusCode = null, body = null;
  await tenantContext.runWithTenant({ tenantId: 11, isRoot: false }, async () => {
    await ent.getEntitlements({ tenantId: 11, db: dbLocked });
    await ent.requireFeature("olt")({}, { status: (c) => { statusCode = c; return { json: (b) => { body = b; } }; } },
      () => { throw new Error("must not pass"); });
  });
  assert.equal(statusCode, 403);
  assert.equal(body.code, "FEATURE_NOT_IN_PLAN");
  assert.equal(body.upgrade, true);
  ent.invalidateEntitlements();
  let nexted = false;
  await ent.requireFeature("olt")({}, { status: () => ({ json: () => {} }) }, () => { nexted = true; });
  assert.equal(nexted, true); // root context passes
});

test("guards wired on OLT/WhatsApp/Accounts/FUP/API surfaces + UI + locales parity", () => {
  assert.match(read("server.js"), /requireFeature\("olt"\)/);
  assert.match(read("server.js"), /requireFeature\("api"\)/);
  assert.match(read("server.js"), /\/api\/entitlements/);
  assert.match(read("routes/glRoutes.js"), /requireFeature\("accounting"\)/);
  assert.match(read("routes/notificationRoutes.js"), /requireWhatsapp/);
  assert.match(read("routes/customerRoutes.js"), /requireFup/);
  assert.match(read("routes/packageRoutes.js"), /requireFeatureWhen\("fup"/);
  assert.match(read("views/admin.ejs"), /entitlements-ui\.js\?v=pr3-entitlements-20261213/);
  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  assert.ok(en.entitlement_locked_prompt && bn.entitlement_locked_prompt);
});

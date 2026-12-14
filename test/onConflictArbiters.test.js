"use strict";
// Regression guard: every ON CONFLICT arbiter must match a live unique
// index. syncMultiTenantUniqueConstraints() replaced single-column
// uniques with (tenant_id, ...) ones, but several upserts still targeted
// the old single column -> "there is no unique or exclusion constraint
// matching the ON CONFLICT specification" (Customer 360 Sync to MikroTik).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

function sourceFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (e.isDirectory()) out.push(...sourceFiles(path.join(dir, e.name)));
    else if (e.name.endsWith(".js")) out.push(path.join(dir, e.name));
  }
  return out;
}
const files = ["controllers", "services", "jobs", "middleware"].flatMap(sourceFiles);
const all = files.map((f) => [f, read(f)]);

test("no stale single-column ON CONFLICT targets remain", () => {
  const stale = [
    /ON CONFLICT\s*\(\s*username\s*\)/i,          // pppoe_users/customers/tombstones -> (tenant_id, username)
    /ON CONFLICT\s*\(\s*name\s*\)/i,              // pppoe_profiles -> (tenant_id, name)
    /ON CONFLICT\s*\(\s*router_id\s*,\s*name\s*\)/i,
    /ON CONFLICT\s*\(\s*event_key\s*,\s*channel\s*\)/i, // notification_templates
    /ON CONFLICT\s*\(\s*event_key\s*\)/i,         // sms_notification_log
  ];
  for (const [f, src] of all) {
    for (const re of stale) assert.ok(!re.test(src), `${f} still has stale target ${re}`);
  }
});

test("tenant-aware targets present at every fixed site", () => {
  const expect = {
    "controllers/customerController.js": [/ON CONFLICT\s*\(tenant_id,\s*username\)/],
    "controllers/pppoeController.js": [/ON CONFLICT \(tenant_id, name\)/, /ON CONFLICT \(tenant_id, username\)/],
    "controllers/resellerPortalController.js": [/ON CONFLICT\(tenant_id, username\)/],
    "controllers/settingsController.js": [/ON CONFLICT\(tenant_id,name\)/],
    "controllers/notificationTemplateController.js": [/ON CONFLICT\(tenant_id,event_key,channel\)/],
    "jobs/billingCron.js": [/ON CONFLICT\(tenant_id,event_key\)/],
  };
  for (const [f, res] of Object.entries(expect)) {
    const src = read(f);
    for (const re of res) assert.match(src, re, f);
  }
  // Sync to MikroTik single-customer path specifically.
  const cc = read("controllers/customerController.js");
  const sync = cc.slice(cc.indexOf("syncSingleCustomerToMikroTik"));
  assert.match(sync, /INSERT INTO pppoe_users[\s\S]{0,600}ON CONFLICT\(tenant_id, username\)/);
});

test("init ensures every arbiter index (dedupe before create)", () => {
  const init = read("db/init.js");
  for (const idx of [
    "uq_pppoe_users_tenant_username ON pppoe_users (tenant_id, username)",
    "uq_customers_tenant_username ON customers (tenant_id, username)",
    "uq_pppoe_profiles_tenant_name ON pppoe_profiles (tenant_id, name)",
    "uq_notification_templates_tenant_event_channel ON notification_templates (tenant_id, event_key, channel)",
    "uq_pop_hotspot_bindings_pop ON pop_hotspot_bindings (pop_id)",
    "uq_reseller_billing_accounts_reseller ON reseller_billing_accounts (reseller_id)",
    "uq_pop_hotspot_packages_pop_profile ON pop_hotspot_packages (pop_id, profile_key)",
    "ADD PRIMARY KEY (tenant_id, username)", // tombstones
    "ADD PRIMARY KEY (tenant_id, event_key)", // sms_notification_log
  ]) assert.ok(init.includes(idx), `missing arbiter: ${idx}`);
  // pppoe_profiles dedupe precedes its unique index.
  assert.ok(init.indexOf("DELETE FROM pppoe_profiles") < init.indexOf("uq_pppoe_profiles_tenant_name"));
});

test("partial-index arbiters carry matching WHERE predicates", () => {
  const cases = [
    ["services/invoiceService.js", /ON CONFLICT \(tenant_id, source_type, source_id\) WHERE source_id IS NOT NULL/],
    ["services/glService.js", /ON CONFLICT \(tenant_id, source_type, source_id\) WHERE source_id IS NOT NULL/],
    ["services/saasBillingService.js", /ON CONFLICT \(tenant_id, event_type, stage, channel, period_key\)\s+WHERE stage IS NOT NULL AND period_key IS NOT NULL/],
    ["services/saasTenantService.js", /ON CONFLICT \(tenant_id, name\) WHERE reseller_id IS NULL AND name = 'FAZ Main \(Direct\)'/],
  ];
  for (const [f, re] of cases) assert.match(read(f), re, f);
});

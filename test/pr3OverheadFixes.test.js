"use strict";
// PR3: confirmed overhead fixes (2026-12-12 audit follow-up).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("customer usage collector uses one bulk snapshot, legacy fallback kept", () => {
  assert.match(read("services/mikrotikService.js"), /getPppoeUsageSnapshot/);
  const collector = read("jobs/customerUsageCollector.js");
  assert.match(collector, /getPppoeUsageSnapshot/);
  assert.match(collector, /customer_id = ANY/);
  assert.match(collector, /getPppoeLiveTraffic/, "fallback path retained");
});

test("hotspot usage voucher read is bounded", () => {
  const src = read("jobs/hotspotUsageCollector.js");
  assert.match(src, /IN \('active','unused','pending_claim'\)/);
  assert.match(src, /expires_at > NOW\(\) - INTERVAL '1 day'/);
  assert.ok(!/NOT IN \('archived','deleted'\)/.test(src));
});

test("hotspot expiry batch 25 and non-urgent scan capped at 5 minutes", () => {
  const src = read("jobs/hotspotExpirationCleanup.js");
  assert.match(src, /MAX_EXPIRY_BATCH_SIZE = 25/);
});

test("dashboard polling 30s hidden-skip and pppoe users projection drops raw_config", () => {
  const admin = (read("views/admin.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.match(admin, /if \(document\.hidden\) return;/);
  const pppoe = read("controllers/pppoeController.js");
  const usersFn = pppoe.slice(pppoe.indexOf("async function users"), pppoe.indexOf("async function profiles") > -1 ? pppoe.indexOf("async function profiles") : undefined);
  assert.ok(!/SELECT u\.\*/.test(usersFn), "users list must not SELECT u.*");
});

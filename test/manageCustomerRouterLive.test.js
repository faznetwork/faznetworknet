"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { resolveLiveIp } = require("../services/routerRemoteService");

test("10009 online in prober snapshot shows online + live IP (Customer 360 source)", () => {
  const snapshot = { state: "online", data: { sessions: [
    { username: "10009", service: "pppoe", address: "10.10.10.9" }] } };
  const live = resolveLiveIp({ username: "10009", sessionRow: null, proberSnapshot: snapshot });
  assert.equal(live.online, true);
  assert.equal(live.liveIp, "10.10.10.9");
  assert.equal(live.source, "prober");
});
test("fresh pppoe_live_sessions fallback online; stale offline", () => {
  const now = new Date();
  const fresh = resolveLiveIp({ username: "10009", proberSnapshot: null, now,
    sessionRow: { address: "10.10.10.9", received_at: new Date(now - 60000) } });
  assert.equal(fresh.online, true); assert.equal(fresh.liveIp, "10.10.10.9");
  const stale = resolveLiveIp({ username: "10009", proberSnapshot: null, now,
    sessionRow: { address: "10.10.10.9", received_at: new Date(now - 10 * 60000) } });
  assert.equal(stale.online, false); assert.equal(stale.liveIp, null);
});
test("search + online APIs use prober source with tenant isolation", () => {
  const routes = fs.readFileSync("routes/remoteRouterRoutes.js", "utf8");
  assert.match(routes, /routerStatusProber/);
  assert.match(routes, /resolveLiveIp/);
  assert.match(routes, /c\.tenant_id=\$1/);
  assert.ok(routes.includes("customerOut(c, snapshot)"));
  const js = fs.readFileSync("public/js/manage-customer-router.js", "utf8");
  assert.ok(!js.includes("mcr_port_settings"), "Port Settings button removed");
  assert.ok(js.includes("/router-remote/access"), "Open Router uses Customer 360 access flow");
});

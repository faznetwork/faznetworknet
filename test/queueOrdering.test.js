"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const svc = new (require("../services/mikrotikService").MikroTikService)();

test("ppp profile writes carry insert-queue-before=first (FUP + package funnel)", async () => {
  const writes = [];
  const conn = { write: async (cmd, params) => { writes.push([cmd, params]); return []; } };
  await svc._writePppProfile(conn, "/ppp/profile/add", ["=name=45 Mbps", "=rate-limit=45M/45M"]);
  await svc._writePppProfile(conn, "/ppp/profile/set", ["=.id=*1", "=name=10006-FUP", "=rate-limit=20M/20M"]);
  assert.ok(writes.every(([, p]) => p.includes("=insert-queue-before=first")));
  const src = read("services/mikrotikService.js");
  // createProfile + updateProfile are the only /ppp/profile add/set sites;
  // ensureFupProfile, package sync and expired profile all funnel through them.
  assert.equal((src.match(/_writePppProfile\(connection,"\/ppp\/profile\/(add|set)"/g) || []).length, 2);
  assert.ok(!/connection\.write\("\/ppp\/profile\/(add|set)"/.test(src));
  assert.match(src, /insertQueueBefore\)\.trim\(\)!=="first"/);
  assert.match(read("services/vpnChrService.js"), /insert-queue-before=first/);
});

test("router rejecting insert-queue-before retries without it, other errors propagate", async () => {
  let calls = 0;
  const conn = { write: async (cmd, params) => {
    calls++;
    if (params.some((p) => p.includes("insert-queue-before"))) throw new Error("unknown parameter insert-queue-before");
    return [{ ok: true }];
  } };
  const out = await svc._writePppProfile(conn, "/ppp/profile/add", ["=name=X"]);
  assert.deepEqual(out, [{ ok: true }]);
  assert.equal(calls, 2);
  const bad = { write: async () => { throw new Error("connection closed"); } };
  await assert.rejects(svc._writePppProfile(bad, "/ppp/profile/add", ["=name=X"]), /connection closed/);
});

test("ensureFupProfile updates existing profile missing queue ordering", async () => {
  const origFetch = svc.fetchExistingProfiles, origCreate = svc.createProfile, origUpdate = svc.updateProfile;
  let updated = null;
  svc.fetchExistingProfiles = async () => [{ id: "*8", name: "10006-FUP", rateLimit: "20M/20M", localAddress: "10.20.0.1", remoteAddress: "pool", dnsServer: "", changeTcpMss: "default", insertQueueBefore: "" }];
  svc.createProfile = async () => { throw new Error("must not create"); };
  svc.updateProfile = async (id, data) => { updated = { id, data }; return {}; };
  try {
    const out = await svc.ensureFupProfile({ name: "10006-FUP", rateLimit: "20M/20M", localAddress: "10.20.0.1", remoteAddress: "pool" });
    assert.equal(out.updated, true);
    assert.equal(updated.id, "*8");
  } finally {
    svc.fetchExistingProfiles = origFetch; svc.createProfile = origCreate; svc.updateProfile = origUpdate;
  }
});

"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const settingsSource = fs.readFileSync(path.join(__dirname, "../controllers/settingsController.js"), "utf8");
const hotspotSource = fs.readFileSync(path.join(__dirname, "../controllers/hotspotController.js"), "utf8");

function functionBody(source, signature, nextSignature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, "Missing function: " + signature);
  const end = source.indexOf(nextSignature, start + signature.length);
  assert.notEqual(end, -1, "Missing function boundary: " + nextSignature);
  return source.slice(start, end);
}

test("profile sync resolves the router runtime and scopes profile upserts and metadata by router ID", () => {
  const body = functionBody(
    settingsSource,
    "async function syncMikrotikProfilesInternal(routerId)",
    "async function saveMikrotik("
  );
  assert.match(body, /mikrotikService\.getMikroTikService\(routerId\)/);
  assert.match(body, /runtime\.fetchExistingProfiles\(\),runtime\.getHotspotProfiles\(\)/);
  assert.match(body, /ON CONFLICT\(tenant_id,name\) DO UPDATE/);
  assert.match(body, /String\(routerId\)/);
  assert.match(body, /const metadataKey="hotspot_profile_metadata_"\+String\(routerId\)/);
  assert.match(body, /upsertSetting\(metadataKey,JSON\.stringify\(liveMetadata\)\)/);
  assert.doesNotMatch(body, /ON CONFLICT\(name\) DO UPDATE/);
  assert.doesNotMatch(body, /upsertSetting\("hotspot_profile_metadata",/);
});

test("profile sync does not swallow RouterOS API failure or write metadata before a successful profile fetch", () => {
  const body = functionBody(
    settingsSource,
    "async function syncMikrotikProfilesInternal(routerId)",
    "async function saveMikrotik("
  );
  const routerFetch = body.indexOf("runtime.getHotspotProfiles()");
  const metadataWrite = body.indexOf("await upsertSetting(metadataKey");
  assert.ok(routerFetch >= 0 && metadataWrite > routerFetch, "metadata write must follow the awaited RouterOS fetch");
  assert.doesNotMatch(body, /getHotspotProfiles\(\)\.catch\(/);
});

test("Hotspot profile listing serves panel profiles when RouterOS is unreachable", () => {
  const body = functionBody(
    hotspotSource,
    "async function profiles(req,res)",
    "function previewProfileScript("
  );
  assert.match(body, /routerAvailable/);
  assert.match(body, /buildPanelProfileRow/);
  assert.match(body, /routerOnly/);
  assert.doesNotMatch(body, /Promise\.all\(\[mikrotikService\.getHotspotProfiles\(\),readProfileMetadata\(\)\]\)/);
});

test("panel-first profile deletion awaits PostgreSQL metadata persistence before best-effort RouterOS deletion", () => {
  const body = functionBody(
    hotspotSource,
    "async function deleteProfile(req,res)",
    "let hotspotListCache="
  );
  const metadataRead = body.indexOf("await readProfileMetadata()");
  const keyDelete = body.indexOf("delete meta[name]");
  const metadataWrite = body.indexOf("await writeProfileMetadata(meta)");
  const routerDelete = body.indexOf("await mikrotikService.deleteHotspotProfile(name,SLOW_ROUTER_TIMEOUTS)");
  const successResponse = body.indexOf("return res.json({");
  assert.ok(metadataRead >= 0 && keyDelete > metadataRead);
  assert.ok(metadataWrite > keyDelete);
  assert.ok(routerDelete > metadataWrite);
  assert.ok(successResponse > routerDelete);
  assert.match(body, /routerSyncWarning/);
  assert.match(body, /catch\(e\)[\s\S]*HOTSPOT_PROFILE_DELETE_FAILED/);
});

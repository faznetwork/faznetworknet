"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");

// Panel is the master for Hotspot profiles: the list must come from panel
// metadata even when MikroTik is unreachable, and a create/update must
// persist the panel metadata first and still succeed when the router push
// fails. The controller is loaded with stubbed db + mikrotikService, the
// same interception pattern as hotspotOptionalSpeedLimit.test.js.
function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

const PANEL_META = {
  "1-Day": { price: 20, validityValue: 1, validityUnit: "days", validityLabel: "1 Day" },
  "1GB": { price: 10, validityValue: 1, validityUnit: "gb", validityLabel: "1 GB", limitBytesTotal: 1073741824 },
  "30-Day": { price: 120, validityValue: 30, validityUnit: "days", validityLabel: "30 Days", rateLimit: "10M/10M", sharedUsers: 1 }
};

function loadHotspotController(state) {
  const controllerPath = path.resolve(__dirname, "../controllers/hotspotController.js");
  const originalLoad = Module._load;
  const db = {
    async query(sql, params = []) {
      state.queries.push({ sql, params });
      if (sql.includes("SELECT value FROM app_settings") && sql.includes("hotspot_profile_metadata")) {
        return { rows: [{ value: JSON.stringify(state.metadata) }] };
      }
      if (sql.includes("INSERT INTO app_settings") && sql.includes("hotspot_profile_metadata")) {
        state.order.push("meta-write");
        state.writtenMetadata = JSON.parse(params[0]);
        return { rows: [] };
      }
      return { rows: [] };
    }
  };
  const mikrotik = {
    async getHotspotProfiles() {
      if (state.routerThrows) throw state.routerThrows;
      return state.routerRows;
    },
    async createHotspotProfile(data) {
      state.order.push("router-create");
      if (state.routerThrows) throw state.routerThrows;
      state.creates.push(data);
      return { name: data.name };
    },
    async updateHotspotProfile(data) {
      state.order.push("router-update");
      if (state.routerThrows) throw state.routerThrows;
      state.updates.push(data);
      return { name: data.name, id: "*1" };
    }
  };
  delete require.cache[controllerPath];
  Module._load = function(request, parent, isMain) {
    if (parent && parent.filename === controllerPath && request === "../db") return db;
    if (parent && parent.filename === controllerPath && request === "../services/mikrotikService") return mikrotik;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(controllerPath);
  } finally {
    Module._load = originalLoad;
  }
}

function freshState() {
  return {
    metadata: JSON.parse(JSON.stringify(PANEL_META)),
    routerRows: [],
    routerThrows: null,
    creates: [],
    updates: [],
    queries: [],
    order: [],
    writtenMetadata: null
  };
}

test("profiles() returns panel profiles with routerAvailable false when MikroTik throws", async () => {
  const state = freshState();
  state.routerThrows = new Error("MikroTik connect timeout");
  const controller = loadHotspotController(state);
  const res = responseRecorder();
  await controller.profiles({}, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.routerAvailable, false);
  assert.equal(res.body.profiles.length, 3);
  const oneDay = res.body.profiles.find(p => p.name === "1-Day");
  assert.equal(oneDay.price, 20);
  assert.equal(oneDay.validityValue, 1);
  assert.equal(oneDay.validityUnit, "days");
  assert.equal(oneDay.validityLabel, "1 Day");
  assert.equal(oneDay.profile_id, "1-Day");
  const oneGb = res.body.profiles.find(p => p.name === "1GB");
  assert.equal(oneGb.validityValue, 0);
  assert.equal(oneGb.validityUnit, "gb");
  assert.equal(oneGb.validityLabel, "1 GB");
  assert.equal(oneGb.limitBytesTotal, 1073741824);
  const thirtyDay = res.body.profiles.find(p => p.name === "30-Day");
  assert.equal(thirtyDay.rateLimit, "10M/10M");
  assert.equal(thirtyDay.sharedUsers, 1);
});

test("profiles() merges live router fields and marks router-only profiles", async () => {
  const state = freshState();
  state.routerRows = [
    { name: "1-Day", rateLimit: "5M/5M", sharedUsers: "2", sessionTimeout: "1d", raw: {} },
    { name: "RouterMade", rateLimit: "", sharedUsers: "1", sessionTimeout: "2d", raw: {} }
  ];
  const controller = loadHotspotController(state);
  const res = responseRecorder();
  await controller.profiles({}, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.routerAvailable, true);
  const oneDay = res.body.profiles.find(p => p.name === "1-Day");
  assert.equal(oneDay.rateLimit, "5M/5M");
  assert.equal(oneDay.sharedUsers, "2");
  assert.equal(oneDay.price, 20);
  const routerMade = res.body.profiles.find(p => p.name === "RouterMade");
  assert.equal(routerMade.routerOnly, true);
  assert.equal(routerMade.price, 0);
  assert.equal(routerMade.validityValue, 2);
  assert.equal(routerMade.validityUnit, "days");
  assert.equal(routerMade.validityLabel, "2 Days");
  assert.equal(res.body.profiles.some(p => p.name === "default"), false);
});

test("createProfile saves panel metadata first and still succeeds when the router push throws", async () => {
  const state = freshState();
  state.metadata = {};
  state.routerThrows = new Error("MikroTik offline");
  const controller = loadHotspotController(state);
  const res = responseRecorder();
  await controller.createProfile({
    body: { name: "9-Day", price: 99, validityValue: 9, validityUnit: "days", sharedUsers: 1, rateLimit: "" }
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.match(res.body.routerSyncWarning || "", /panel/i);
  assert.match(res.body.routerSyncWarning || "", /Sync/);
  assert.ok(state.writtenMetadata, "metadata must be written even when the router is down");
  assert.equal(state.writtenMetadata["9-Day"].price, 99);
  assert.equal(state.writtenMetadata["9-Day"].validityValue, 9);
  assert.equal(state.writtenMetadata["9-Day"].validityUnit, "days");
  assert.ok(state.order.indexOf("meta-write") < state.order.indexOf("router-create"), "panel save must happen before the router push");
});

test("updateProfile saves panel metadata first and still succeeds when the router push throws", async () => {
  const state = freshState();
  state.routerThrows = new Error("MikroTik offline");
  const controller = loadHotspotController(state);
  const res = responseRecorder();
  await controller.updateProfile({
    params: { id: "30-Day" },
    body: { name: "30-Day", price: 130, validityValue: 30, validityUnit: "days", sharedUsers: 1, rateLimit: "10M/10M" }
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.match(res.body.routerSyncWarning || "", /panel/i);
  assert.equal(state.writtenMetadata["30-Day"].price, 130);
  assert.ok(state.order.indexOf("meta-write") < state.order.indexOf("router-update"), "panel save must happen before the router push");
});

test("createProfile still pushes to the router on the happy path", async () => {
  const state = freshState();
  state.metadata = {};
  const controller = loadHotspotController(state);
  const res = responseRecorder();
  await controller.createProfile({
    body: { name: "9-Day", price: 99, validityValue: 9, validityUnit: "days", sharedUsers: 1, rateLimit: "" }
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.routerSyncWarning, undefined);
  assert.equal(state.creates.length, 1);
  assert.equal(state.creates[0].name, "9-Day");
  assert.equal(state.writtenMetadata["9-Day"].price, 99);
});

test("create/update write panel metadata before the router push in source order", () => {
  const source = fs.readFileSync(path.join(__dirname, "../controllers/hotspotController.js"), "utf8");
  const createStart = source.indexOf("async function createProfile(req,res)");
  const createEnd = source.indexOf("async function updateProfile(req,res)", createStart);
  const createBody = source.slice(createStart, createEnd);
  assert.ok(createBody.indexOf("await writeProfileMetadata(meta)") < createBody.indexOf("await mikrotikService.createHotspotProfile"));
  assert.match(createBody, /routerSyncWarning/);
  const updateStart = source.indexOf("async function updateProfile(req,res)");
  const updateEnd = source.indexOf("async function syncProfiles(req,res)", updateStart);
  const updateBody = source.slice(updateStart, updateEnd);
  assert.ok(updateBody.indexOf("await writeProfileMetadata(meta)") < updateBody.indexOf("await mikrotikService.updateHotspotProfile"));
  assert.match(updateBody, /routerSyncWarning/);
});

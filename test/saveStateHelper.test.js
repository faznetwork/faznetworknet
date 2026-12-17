"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createTracker, snapshotContainer } = require("../public/js/save-state-helper");

test("clean Saved -> dirty Save changes -> revert to clean", () => {
  let value = "a";
  const states = [];
  const tracker = createTracker({ getSnapshot: () => value, onState: (s) => states.push({ ...s }) });
  assert.equal(tracker.isDirty(), false);
  value = "b";
  assert.equal(tracker.check(), true);
  assert.equal(tracker.isDirty(), true);
  value = "a"; // reverted to baseline
  assert.equal(tracker.check(), false);
  assert.equal(tracker.isDirty(), false);
  assert.equal(states.at(-1).clean, true);
});

test("saving lock, success updates baseline snapshot", async () => {
  let value = "a";
  const tracker = createTracker({ getSnapshot: () => value, onState: () => {} });
  value = "b";
  tracker.check();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const first = tracker.save(async () => { calls += 1; await gate; });
  assert.equal(tracker.isSaving(), true);
  assert.equal(await tracker.save(async () => { calls += 1; }), false); // locked
  release();
  assert.equal(await first, true);
  assert.equal(calls, 1);
  assert.equal(tracker.isDirty(), false);
  assert.equal(tracker.check(), false); // "b" is the new baseline
  value = "a";
  assert.equal(tracker.check(), true); // old value is now a change
});

test("error stays dirty with real message, retry can succeed", async () => {
  let value = "a";
  const tracker = createTracker({ getSnapshot: () => value, onState: () => {} });
  value = "b";
  tracker.check();
  assert.equal(await tracker.save(async () => { throw new Error("Server said no"); }), false);
  assert.equal(tracker.isDirty(), true);
  assert.equal(tracker.isSaving(), false);
  assert.equal(tracker.getError(), "Server said no");
  assert.equal(await tracker.save(async () => {}), true);
  assert.equal(tracker.isDirty(), false);
  assert.equal(tracker.getError(), null);
});

test("refreshBaseline after async load reads clean; clean save is a no-op", async () => {
  let value = "";
  const tracker = createTracker({ getSnapshot: () => value, onState: () => {} });
  value = "loaded-from-server";
  tracker.refreshBaseline();
  assert.equal(tracker.check(), false);
  let calls = 0;
  assert.equal(await tracker.save(async () => { calls += 1; }), false);
  assert.equal(calls, 0);
});

test("snapshot captures unchecked false, excludes file/test fields", () => {
  const fields = [
    { id: "name", type: "text", value: "FAZ", className: "" },
    { id: "enabled", type: "checkbox", value: "on", checked: false, className: "" },
    { id: "logoFile", type: "file", value: "C:\\fakepath\\logo.png", className: "" },
    { id: "testTo", type: "text", value: "017", className: "" },
    { id: "", name: "mode", type: "radio", value: "both", checked: true, className: "" }
  ];
  const container = { querySelectorAll: () => fields };
  const snap = snapshotContainer(container, ["testTo"]);
  assert.match(snap, /name=FAZ/);
  assert.match(snap, /enabled=0:on/);
  assert.match(snap, /mode=1:both/);
  assert.doesNotMatch(snap, /logoFile|testTo/);
});

test("helper wiring: explicit per-form attach, no global interceptor, i18n parity", () => {
  const root = path.join(__dirname, "..");
  const helper = fs.readFileSync(path.join(root, "public/js/save-state-helper.js"), "utf8");
  assert.doesNotMatch(helper, /document\.addEventListener\("(click|submit)"/);
  assert.match(helper, /faz-dirty-save-btn\{min-width:170px/);
  assert.match(helper, /is-clean/);
  assert.match(helper, /is-dirty/);
  assert.match(helper, /faz-dirty-save-spinner/);

  const admin = fs.readFileSync(path.join(root, "views/admin.ejs"), "utf8");
  assert.ok(admin.indexOf("save-state-helper.js") < admin.indexOf("admin-app.js"), "helper loads before admin-app");
  const accounts = fs.readFileSync(path.join(root, "views/accounts.ejs"), "utf8");
  assert.ok(accounts.indexOf("save-state-helper.js") < accounts.indexOf("accounts.js"), "helper loads before accounts");

  const app = fs.readFileSync(path.join(root, "public/js/admin-app.js"), "utf8");
  for (const key of ["brand", "billing", "sms", "webhooks"]) {
    assert.match(app, new RegExp("attachDirtySave\\('" + key + "'"), key + " wired");
  }
  assert.match(fs.readFileSync(path.join(root, "public/js/daily-digest-settings.js"), "utf8"), /FazDirtySave\.attach/);
  assert.match(fs.readFileSync(path.join(root, "public/js/hotspot-portal-settings.js"), "utf8"), /FazDirtySave\.attach/);
  assert.match(fs.readFileSync(path.join(root, "public/js/accounts.js"), "utf8"), /FazDirtySave\.attach/);

  const en = JSON.parse(fs.readFileSync(path.join(root, "public/locales/en.json"), "utf8"));
  const bn = JSON.parse(fs.readFileSync(path.join(root, "public/locales/bn.json"), "utf8"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  for (const key of ["saved", "save_changes", "saving"]) {
    assert.ok(en[key] && bn[key], key + " in both locales");
  }
});

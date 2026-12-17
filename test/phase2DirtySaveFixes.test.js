"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { runAction } = require("../public/js/save-state-helper");
const mikrotikService = require("../services/mikrotikService");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

function loadEarlyJsonHelpers(mockFetch) {
  const src = read("public/js/admin-app-early.js");
  // Extract the jsonFetch / assertJsonOk / jsonFetchStrict block cleanly
  const start = src.indexOf("window.jsonFetch = async function");
  const end = src.indexOf("function safeSetText");
  assert.ok(start >= 0 && end > start, "jsonFetch helpers block must exist in admin-app-early.js");
  const snippet = src.slice(start, end);
  const windowObj = { location: { href: "" } };
  const ctx = vm.createContext({
    window: windowObj,
    fetch: mockFetch,
    AbortController,
    setTimeout,
    clearTimeout,
    console,
    Error
  });
  vm.runInContext(snippet, ctx);
  return windowObj;
}

test("FazDirtySave.runAction prevents concurrent double-submit and restores button state", async () => {
  const attrs = {};
  const btn = {
    disabled: false,
    innerHTML: '<i class="bi bi-trash"></i> Delete',
    dataset: {},
    isConnected: true,
    setAttribute(k, v) { attrs[k] = v; },
    removeAttribute(k) { delete attrs[k]; }
  };

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;

  const p1 = runAction(btn, async () => {
    calls += 1;
    await gate;
    return "done";
  }, { busyLabel: "Deleting…" });

  assert.equal(btn.disabled, true);
  assert.equal(attrs["aria-busy"], "true");
  assert.match(btn.innerHTML, /faz-action-spinner/);
  assert.match(btn.innerHTML, /Deleting…/);

  // Second concurrent invocation must be ignored while first is in flight
  const p2 = runAction(btn, async () => {
    calls += 1;
    return "duplicate";
  }, { busyLabel: "Deleting…" });

  assert.equal(await p2, undefined);
  assert.equal(calls, 1);

  release();
  assert.equal(await p1, "done");
  assert.equal(calls, 1);
  assert.equal(btn.disabled, false);
  assert.equal(attrs["aria-busy"], undefined);
  assert.equal(btn.innerHTML, '<i class="bi bi-trash"></i> Delete');

  // Error path must also unlock & restore button cleanly
  await assert.rejects(
    () => runAction(btn, async () => { throw new Error("Server failed"); }, { busyLabel: "Saving…" }),
    /Server failed/
  );
  assert.equal(btn.disabled, false);
  assert.equal(btn.dataset.fazActionBusy, undefined);
  assert.equal(btn.innerHTML, '<i class="bi bi-trash"></i> Delete');

  // restoreDisabled callback controls post-action disabled state
  await runAction(btn, async () => "ok", { restoreDisabled: (ok) => ok });
  assert.equal(btn.disabled, true);
});

test("jsonFetchStrict rejects fake-success HTTP 200 { success: false } and non-2xx responses", async () => {
  // 1) HTTP 200 with { success: false } must throw
  const h1 = loadEarlyJsonHelpers(async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => ({ success: false, message: "Router refused update" }),
    text: async () => JSON.stringify({ success: false, message: "Router refused update" })
  }));
  await assert.rejects(
    () => h1.jsonFetchStrict("/api/test", { method: "POST" }),
    /Router refused update/
  );

  // 2) HTTP 500 JSON must throw and jsonFetch must mark success: false
  const h2 = loadEarlyJsonHelpers(async () => ({
    ok: false,
    status: 500,
    headers: { get: () => "application/json" },
    json: async () => ({ message: "Database timeout" }),
    text: async () => JSON.stringify({ message: "Database timeout" })
  }));
  await assert.rejects(
    () => h2.jsonFetchStrict("/api/test", { method: "POST" }),
    /Database timeout/
  );
  const legacyRes = await h2.jsonFetch("/api/test", { method: "POST" });
  assert.equal(legacyRes.success, false);
  assert.equal(legacyRes.status, 500);

  // 3) HTTP 200 with { success: true } resolves cleanly
  const h3 = loadEarlyJsonHelpers(async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => ({ success: true, id: 99 }),
    text: async () => JSON.stringify({ success: true, id: 99 })
  }));
  const okData = await h3.jsonFetchStrict("/api/test", { method: "POST" });
  assert.equal(okData.success, true);
  assert.equal(okData.id, 99);
});

test("Expense Edit preserves saved Paid From (channel) across DB, controller, GL, and UI", () => {
  const schema = read("db/schema.sql");
  const initJs = read("db/init.js");
  const reportCtrl = read("controllers/reportController.js");
  const glService = read("services/glService.js");
  const accountsJs = read("public/js/accounts.js");

  assert.match(schema, /ALTER TABLE expenses ADD COLUMN IF NOT EXISTS channel/i);
  assert.match(initJs, /ALTER TABLE expenses ADD COLUMN IF NOT EXISTS channel/i);
  assert.match(reportCtrl, /COALESCE\(channel,'cash'\)\s+AS channel/i);
  assert.match(reportCtrl, /channel=\$7|channel=\$8|channel\s*=\s*\$\d+/);
  assert.match(glService, /COALESCE\(e\.channel,'cash'\)\s+AS channel/i);
  assert.match(accountsJs, /row\?\.channel\s*\|\|\s*row\?\.paid_from\s*\|\|\s*"cash"/);
  assert.match(accountsJs, /FazDirtySave\.attach/);
  assert.match(accountsJs, /FazDirtySave\.runAction/);
});

test("Support Create Ticket duplicate submit handler removed in rbac-sidebar.js", () => {
  const rbac = read("public/js/rbac-sidebar.js");
  assert.match(rbac, /const hadSupportLoader\s*=\s*typeof window\.loadSupportTickets\s*===\s*'function'/);
  assert.match(rbac, /if\(typeof window\.loadSupportTickets!=='function'\)\s*window\.loadSupportTickets=/);
  assert.match(rbac, /!hadSupportLoader&&ticketForm&&!ticketForm\.dataset\.supportSubmitBound/);
  assert.match(rbac, /prev\s*=\s*lastTotpPolicy/);
  assert.match(rbac, /if\(prev\)sel\.value=prev/);
});

test("Package Change Approve/Reject fixes undefined v bug", () => {
  const app = read("public/js/admin-app.js");
  const start = app.indexOf("request.current_plan_name");
  assert.ok(start > 0);
  const block = app.slice(start - 200, start + 1200);
  assert.doesNotMatch(block, /Number\(v\s*\|\|\s*0\)/);
  assert.match(block, /Number\(request\.current_price\s*\|\|\s*0\)/);
  assert.match(block, /Number\(request\.requested_price\s*\|\|\s*0\)/);
});

test("Hotspot Server Profiles sends cleared/empty fields on edit (UI + controller + MikroTik service)", () => {
  const ui = read("public/js/hotspot-server-profiles.js");
  const ctrl = read("controllers/hotspotController.js");
  assert.match(ui, /if\s*\(editing\s*\|\|\s*normalized\)\s*payload\[key\]\s*=\s*normalized/);
  assert.match(ui, /if\s*\(editing\s*\|\|\s*macPwd\)\s*payload\.macAuthPassword\s*=\s*macPwd/);
  assert.match(ui, /else if\s*\(editing\)\s*payload\.sslCertificate\s*=\s*'none'/);
  assert.match(ui, /FazDirtySave\.attach/);

  assert.match(ctrl, /function serverProfilePayload\(body=\{\},\s*options=\{\}\)/);
  assert.match(ctrl, /serverProfilePayload\(body,\{allowClear:true\}\)/);

  // Unit test MikroTik service param builder with allowBlank: true (3rd arg: context)
  const params = mikrotikService._hotspotServerProfileParams(
    { name: "prof1", hotspotAddress: "", dnsName: "", macAuthPassword: "", sslCertificate: "none", loginBy: ["http-chap", "mac"] },
    { ".id": "*1" },
    { allowBlank: true }
  );
  assert.ok(params.includes("=hotspot-address="), "cleared hotspot-address must be sent");
  assert.ok(params.includes("=dns-name="), "cleared dns-name must be sent");
  assert.ok(params.includes("=mac-auth-password="), "cleared mac-auth-password must be sent");
  assert.ok(params.includes("=ssl-certificate=none"), "cleared ssl-certificate must be set to none");
});

test("Phase 2 Priority 1-3 fixes verified across frontend modules", () => {
  const app = read("public/js/admin-app.js");
  const early = read("public/js/admin-app-early.js");
  const hsUsers = read("public/js/hotspot-users-clean.js");
  const routerRemote = read("public/js/router-remote.js");
  const fup = read("public/js/customer-fup.js");
  const mcr = read("public/js/manage-customer-router.js");
  const pop = read("public/js/pop-reseller-admin.js");

  // Hotspot Subscribers: stop defaulting mac_lock checked; align Reset MAC payload
  assert.doesNotMatch(hsUsers, /mac_lock\.checked\s*=\s*selected\.mac_lock\s*!==\s*false/);
  assert.match(hsUsers, /mac_lock\.checked\s*=\s*selected\.mac_lock\s*===\s*true/);
  assert.match(hsUsers, /JSON\.stringify\(\{\s*mac_lock:\s*false\s*\}\)/);
  assert.match(hsUsers, /FazDirtySave\.attach/);
  assert.match(hsUsers, /FazDirtySave\.runAction/);

  // Static IP & FUP
  assert.match(routerRemote, /!r\.ok\s*\|\|\s*d\.success\s*===\s*false/);
  assert.match(routerRemote, /Customer is offline and no IP address is entered/);
  assert.doesNotMatch(routerRemote, /tempLinkModal|tempLinkBtn/);
  assert.match(routerRemote, /FazDirtySave\.attach/);
  assert.match(routerRemote, /FazDirtySave\.runAction/);

  assert.match(fup, /fup360ModalError/);
  assert.match(fup, /FazDirtySave\.attach/);
  assert.match(fup, /FazDirtySave\.runAction/);

  // FAZ Care & POP/Reseller
  assert.match(mcr, /FazDirtySave\.runAction/);
  assert.match(pop, /FazDirtySave\.attach/);
  assert.match(pop, /FazDirtySave\.runAction/);

  // Admin app fixes
  assert.match(app, /hydratedValidityDays\s*=\s*Number\(t\.validity_days\s*\?\?\s*t\.days_remaining\s*\?\?\s*matchedPlan\?\.validity_days\s*\?\?\s*30\)/);
  assert.match(app, /if\(oltEditingId&&!String\(payload\.managementPassword\|\|''\)\.trim\(\)\)delete payload\.managementPassword;/);
  assert.match(app, /whSecretRegenerate[\s\S]{0,900}text-danger/);
  assert.match(app, /const accounts=saved\?\.data\|\|saved\?\.accounts\|\|\{\};[\s\S]{0,400}fazDirtySaveApis\.mfs\?\.refreshBaseline\(\)/);
  assert.doesNotMatch(app, /paymentWebhookSettingsForm['"]?\)\??\.addEventListener\(['"]submit/);
  assert.doesNotMatch(app, /cpWalletBadge\.textContent='Wallet ৳0\.00'/);
  assert.match(app, /cpWalletBadge\.textContent='Wallet —'/);
  assert.match(app, /isDisabled:\(\)=>!isTestVerified\(\)/);
  assert.match(app, /window\.__customerFormDirtyApi\s*=\s*window\.FazDirtySave\.attach\([\s\S]{0,200}mode:\s*'create'/);
  assert.match(app, /window\.__customerFormDirtyApi\.setMode\('edit'\)/);
  assert.match(app, /window\.__cpDirtyApi\s*=\s*window\.FazDirtySave\.attach/);

  // Early app strict fetch + dirty save
  assert.match(early, /window\.jsonFetchStrict\s*=/);
  assert.match(early, /FazDirtySave\.attach/);
  assert.match(early, /FazDirtySave\.runAction/);

  // Views load save-state-helper before dependent scripts
  const profileView = read("views/customer-profile.ejs");
  const mcrView = read("views/manage-customer-router.ejs");
  assert.ok(profileView.indexOf("save-state-helper.js?v=phase2-dirty-20261217") < profileView.indexOf("customer-fup.js?v=phase2-dirty-20261217"));
  assert.ok(mcrView.indexOf("save-state-helper.js?v=phase2-dirty-20261217") < mcrView.indexOf("manage-customer-router.js?v=phase2-dirty-20261217"));
});

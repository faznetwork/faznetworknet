"use strict";
// Phase 4A — Complete Easy Bengali Mode (সহজ বাংলা).
// Verifies the centralized locale dictionaries, the shared i18n helper, and that
// every target portal template wires the helper + a language toggle.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const EN_PATH = path.join(ROOT, "public", "locales", "en.json");
const BN_PATH = path.join(ROOT, "public", "locales", "bn.json");
const I18N_PATH = path.join(ROOT, "public", "js", "i18n.js");

// Templates that must include the i18n helper + a language toggle.
// Reseller workspace pages get their toggle from the shared topbar partial.
const PORTAL_TEMPLATES = [
  "views/admin.ejs",
  "views/customer-profile.ejs",
  "views/reseller-login.ejs",
  "views/reseller-accept-invite.ejs",
  "views/reseller-dashboard.ejs",
  "views/reseller-customers.ejs",
  "views/reseller-customer-profile.ejs",
  "views/reseller-payments.ejs",
  "views/reseller-vouchers.ejs",
  "views/customer-dashboard.ejs",
  "views/new-connection.ejs",
  "public/payment.html",
];
const SHARED_PARTIALS = [
  "views/partials/reseller-topbar.ejs",
  "views/partials/reseller-sidebar.ejs",
];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("locale dictionaries parse cleanly with 100% key parity and no empty values", () => {
  const en = readJson(EN_PATH);
  const bn = readJson(BN_PATH);
  const enKeys = Object.keys(en).sort();
  const bnKeys = Object.keys(bn).sort();
  assert.ok(enKeys.length > 100, "en.json should carry the full portal vocabulary");
  assert.deepEqual(bnKeys, enKeys, "bn.json must have exactly the same keys as en.json (no missing Bengali translations)");
  for (const key of enKeys) {
    assert.equal(typeof en[key], "string", `en.${key} must be a string`);
    assert.equal(typeof bn[key], "string", `bn.${key} must be a string`);
    assert.ok(en[key].trim().length > 0, `en.${key} must not be empty`);
    assert.ok(bn[key].trim().length > 0, `bn.${key} must not be empty (no empty Bengali values)`);
  }
});

test("Bengali translations use everyday Bengali for customer-facing actions", () => {
  const bn = readJson(BN_PATH);
  // সহজ বাংলা: the exact natural terms the task names.
  assert.equal(bn.download_invoice, "ইনভয়েস ডাউনলোড");
  assert.equal(bn.bill_payment, "বিল পরিশোধ");
  assert.equal(bn.new_connection, "নতুন কানেকশন");
  assert.equal(bn.package_change, "প্যাকেজ পরিবর্তন");
  assert.equal(bn.support_ticket, "সাপোর্ট টিকেট");
  assert.equal(bn.referral_bonus, "রেফারেল বোনাস");
  assert.equal(bn.expiry, "মেয়াদ শেষ");
  // And they must not just be the English text copied over.
  const en = readJson(EN_PATH);
  for (const key of ["download_invoice", "bill_payment", "new_connection", "package_change", "support_ticket", "referral_bonus"]) {
    assert.notEqual(bn[key], en[key], `bn.${key} must differ from the English text`);
    assert.match(bn[key], /[\u0980-\u09FF]/, `bn.${key} must contain Bengali script`);
  }
});

test("i18n helper parses cleanly and exposes the centralized engine", () => {
  const src = fs.readFileSync(I18N_PATH, "utf8");
  // Syntax check without executing (it is a browser script).
  new vm.Script(src, { filename: "public/js/i18n.js" });
  assert.match(src, /window\.FazI18n\s*=/, "helper must expose window.FazI18n");
  assert.match(src, /faz_lang/, "helper must persist the language as faz_lang");
  assert.match(src, /faz_preferred_lang/, "helper must migrate the legacy faz_preferred_lang key");
  assert.match(src, /document\.documentElement\.lang/, "helper must sync <html lang>");
  assert.match(src, /data-key/, "helper must apply [data-key] translations");
  assert.match(src, /data-placeholder-key/, "helper must apply [data-placeholder-key] translations");
  assert.match(src, /MutationObserver/, "helper must translate dynamically added content");
  assert.match(src, /window\.updateLanguage\s*=/, "helper must keep the updateLanguage compatibility shim");
  assert.match(src, /window\.translations\s*=/, "helper must keep the translations compatibility object");
});

test("i18n helper and locale dictionaries are served cleanly over HTTP", async () => {
  const express = require("express");
  const app = express();
  app.use(express.static(path.join(ROOT, "public")));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const helper = await fetch(`${base}/js/i18n.js`);
    assert.equal(helper.status, 200, "GET /js/i18n.js must return 200");
    assert.match(helper.headers.get("content-type") || "", /javascript/, "i18n.js must be served as JavaScript");
    const helperText = await helper.text();
    assert.ok(helperText.includes("FazI18n"), "served i18n.js must contain the FazI18n engine");
    new vm.Script(helperText, { filename: "served i18n.js" });

    for (const locale of ["en", "bn"]) {
      const res = await fetch(`${base}/locales/${locale}.json`);
      assert.equal(res.status, 200, `GET /locales/${locale}.json must return 200`);
      assert.match(res.headers.get("content-type") || "", /json/, `/${locale}.json must be served as JSON`);
      const data = await res.json();
      assert.ok(Object.keys(data).length > 100, `${locale}.json must carry the full vocabulary`);
    }
    const enServed = await (await fetch(`${base}/locales/en.json`)).json();
    const bnServed = await (await fetch(`${base}/locales/bn.json`)).json();
    assert.deepEqual(Object.keys(bnServed).sort(), Object.keys(enServed).sort(), "served dictionaries must keep key parity");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("every target template includes the i18n helper and a language toggle", () => {
  for (const rel of PORTAL_TEMPLATES) {
    let src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    // P0: public pages get header (and its langSelect) from the shared partial.
    if (src.includes("partials/public-header")) {
      src += "\n" + fs.readFileSync(path.join(ROOT, "views/partials/public-header.ejs"), "utf8");
    }
    // Phase 2: standalone admin pages get sidebar (and its langSelect)
    // from the shared admin shell partial.
    if (src.includes("partials/admin-shell-open")) {
      src += "\n" + fs.readFileSync(path.join(ROOT, "views/partials/admin-shell-open.ejs"), "utf8");
    }
    assert.ok(src.includes('/js/i18n.js'), `${rel} must load /js/i18n.js`);
    // The toggle lives in the template itself, or (reseller workspace pages) in the
    // shared topbar partial that the page includes.
    const hasToggle = src.includes('id="langSelect"') || src.includes("data-lang-select") || src.includes("data-set-lang");
    const usesTopbar = src.includes("partials/reseller-topbar");
    assert.ok(hasToggle || usesTopbar, `${rel} must include a language toggle (langSelect) or the reseller topbar`);
  }
  const topbar = fs.readFileSync(path.join(ROOT, "views/partials/reseller-topbar.ejs"), "utf8");
  assert.ok(topbar.includes('id="langSelect"'), "reseller topbar must carry the English / বাংলা toggle");
  assert.ok(topbar.includes('value="bn"'), "reseller topbar toggle must offer বাংলা");
  assert.ok(topbar.includes('value="en"'), "reseller topbar toggle must offer English");
});

test("every data-key used in the templates exists in both dictionaries", () => {
  const en = readJson(EN_PATH);
  const bn = readJson(BN_PATH);
  const files = [...PORTAL_TEMPLATES, ...SHARED_PARTIALS];
  const used = new Set();
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const m of src.matchAll(/data-key="([^"]+)"/g)) used.add(m[1]);
    for (const m of src.matchAll(/data-placeholder-key="([^"]+)"/g)) used.add(m[1]);
  }
  assert.ok(used.size > 100, "templates should use a broad set of translation keys");
  const missingEn = [...used].filter((k) => !(k in en));
  const missingBn = [...used].filter((k) => !(k in bn));
  assert.deepEqual(missingEn, [], `data-key missing from en.json: ${missingEn.join(", ")}`);
  assert.deepEqual(missingBn, [], `data-key missing from bn.json: ${missingBn.join(", ")}`);
});

test("admin panel is wired to the centralized engine (no inline dictionary)", () => {
  const src = (fs.readFileSync(path.join(ROOT, "views/admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.ok(src.includes('<script src="/js/i18n.js"></script>'), "admin.ejs must load the centralized helper");
  assert.ok(src.includes("window.FazI18n"), "admin.ejs must reference the FazI18n engine");
  assert.ok(!src.includes("const translations = {"), "admin.ejs must not keep the old inline translations object");
  assert.ok(src.includes('id="langSelect"'), "admin.ejs must keep the #langSelect toggle");
  // Newer modules are covered in the sidebar.
  for (const key of ["ipdr_btrc_reports", "cash_handover", "device_list", "mikrotik_routers", "olt_devices", "stock_inventory", "mikrotik_discovery"]) {
    assert.ok(src.includes(`data-key="${key}"`), `admin.ejs sidebar must cover ${key}`);
  }
  for (const key of ["olt_onu_list", "fiber_topology"]) {
    assert.ok(src.includes(`key: '${key}'`) || src.includes(`data-key="${key}"`), `admin UI must cover ${key}`);
  }
});

test("customer 360 top bar drops redundant invoice buttons; per-payment PDF receipt stays translatable", () => {
  const profile = fs.readFileSync(path.join(ROOT, "views/customer-profile.ejs"), "utf8");
  assert.ok(!profile.includes('id="downloadInvoicePdf"'), "Customer 360 top bar must not show Download PDF Invoice");
  assert.ok(!profile.includes('id="emailInvoicePdf"'), "Customer 360 top bar must not show Email Invoice");
  assert.ok(!profile.includes('data-key="download_invoice"'), "Customer 360 must not tag a removed top-bar invoice button");
  assert.ok(!profile.includes('data-key="email_invoice"'), "Customer 360 must not tag a removed top-bar email button");
  assert.ok(profile.includes('data-key="pdf_receipt"'), "Billing & Payment History must keep the per-payment PDF Receipt action");
  assert.ok(profile.includes('/receipt/pdf"'), "Billing & Payment History must keep the per-payment PDF download link");
  const topbar = fs.readFileSync(path.join(ROOT, "views/partials/reseller-topbar.ejs"), "utf8");
  assert.ok(topbar.includes('data-key="change_password"'), "reseller topbar must tag the password button");
  assert.ok(topbar.includes('data-key="change_reseller_password"'), "reseller change-password modal must be tagged");
  const selfCare = fs.readFileSync(path.join(ROOT, "views/customer-dashboard.ejs"), "utf8");
  assert.ok(selfCare.includes('data-key="download_invoice"'), "Self-Care must keep the Download PDF Invoice action");
  assert.ok(selfCare.includes('data-key="pay_bill"'), "Self-Care must tag the Pay Bill action");
});

test("MikroTik section strings have en/bn keys and are wired", () => {
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, "public/locales/en.json"), "utf8"));
  const bn = JSON.parse(fs.readFileSync(path.join(ROOT, "public/locales/bn.json"), "utf8"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort(), "locale parity");
  const app = fs.readFileSync(path.join(ROOT, "public/js/admin-app.js"), "utf8");
  const keys = ["mikrotik_management","mikrotik_backups","mikrotik_test","mikrotik_edit","mikrotik_delete","mikrotik_add_router","mikrotik_saved_gateways","mikrotik_col_router","mikrotik_col_status","mikrotik_col_actions","mikrotik_backups_title","mikrotik_backup_now","mikrotik_config_history","mikrotik_close","mikrotik_download","mikrotik_no_backups"];
  for (const k of keys) {
    assert.ok(en[k] && bn[k] && en[k] !== bn[k], `${k} translated`);
    assert.ok(app.includes(`mt('${k}'`), `${k} wired in admin-app.js`);
  }
  const admin = fs.readFileSync(path.join(ROOT, "views/admin.ejs"), "utf8");
  assert.match(admin, /admin-app\.js\?v=no-sync-expired-btn-20261219/);
});

test("loadDevices esc defined before first use (no TDZ blank page)", () => {
  const fs = require("node:fs"); const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "..", "public", "js", "admin-app.js"), "utf8");
  const fn = src.slice(src.indexOf("async function loadDevices()"));
  assert.ok(fn.indexOf("const esc = escapeHtml;") < fn.indexOf("esc(mt('mikrotik_loading'"));
});

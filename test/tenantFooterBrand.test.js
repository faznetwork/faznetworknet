"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ejs = require("ejs");

const ROOT = path.join(__dirname, "..");
const PUBLIC_PAGES = ["index", "about", "compliance", "contact", "coverage", "network", "packages", "privacy", "refund", "support", "terms"];

function render(page, brandSettings) {
  const file = path.join(ROOT, "views", `${page}.ejs`);
  return ejs.render(fs.readFileSync(file, "utf8"), {
    brandSettings,
    packages: [],
    publicPppoePackages: [],
    areas: [],
    areasJson: "[]",
    portalBaseUrl: "https://ridingisp.faznetwork.com",
  }, { filename: file });
}

const tenantBrand = {
  company_name: "ridingisp",
  company_tagline: "Fast fiber for your home.",
  footer_copyright: "",
  support_phone: "",
  whatsapp_number: "",
  office_address: "",
  support_hours: "",
  btrc_license_number: "",
};

test("public page footers show the tenant brand and tagline, never hardcoded FAZNETWORK", () => {
  for (const page of PUBLIC_PAGES) {
    const html = render(page, tenantBrand);
    assert.ok(!/FAZ <span/.test(html), `${page}: hardcoded FAZ <span> footer brand leaked`);
    assert.ok(!html.includes("FAZNETWORK"), `${page}: FAZNETWORK leaked into tenant page`);
    assert.ok(html.includes(">ridingisp<"), `${page}: tenant company_name missing from footer`);
    assert.ok(html.includes("Fast fiber for your home."), `${page}: tenant tagline missing from footer`);
    assert.ok(html.includes("© " + new Date().getFullYear() + " ridingisp"), `${page}: copyright line not tenant-branded`);
  }
});

test("public page footer hides the tagline line when the tenant set none", () => {
  const html = render("about", { ...tenantBrand, company_tagline: "" });
  assert.ok(!html.includes("Smart Hotspot services."), "root tagline leaked to tenant without a tagline");
  assert.ok(html.includes(">ridingisp<"), "tenant company_name missing from footer");
});

test("root footer keeps FAZ NETWORK with the default tagline, escaped once", () => {
  const html = render("index", {
    ...tenantBrand,
    company_name: "FAZ NETWORK",
    company_tagline: "Fiber Internet & Smart Hotspot services.",
    support_phone: "01339932887",
  });
  assert.ok(html.includes(">FAZ NETWORK<"), "root brand missing from footer");
  assert.ok(html.includes("Fiber Internet &amp; Smart Hotspot services."), "root tagline missing or double-escaped");
  assert.ok(!html.includes("&amp;amp;"), "tagline double-escaped");
});

test("company_tagline is a real brand setting: default, tenant blanking, admin wiring", () => {
  const appSettings = fs.readFileSync(path.join(ROOT, "services", "appSettings.js"), "utf8");
  assert.ok(appSettings.includes('company_tagline:"Fiber Internet & Smart Hotspot services."'), "root default tagline missing");
  assert.ok(appSettings.includes('if(!Object.prototype.hasOwnProperty.call(map,"company_tagline"))map.company_tagline="";'), "tenant tagline not blanked when unset");
  assert.ok(appSettings.includes("company_tagline:s.company_tagline"), "getBrandSettings does not expose company_tagline");

  const settingsController = fs.readFileSync(path.join(ROOT, "controllers", "settingsController.js"), "utf8");
  assert.ok(settingsController.includes("company_tagline:{max:200}"), "settings rule for company_tagline missing");

  const admin = (fs.readFileSync(path.join(ROOT, "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.ok(admin.includes('id="setCompanyTagline"'), "admin tagline field missing");
  assert.ok(admin.includes("setCompanyTagline:s.company_tagline||''"), "admin tagline fill wiring missing");
  assert.ok(admin.includes("company_tagline:document.getElementById('setCompanyTagline').value"), "admin tagline submit wiring missing");
});

test("verify-otp and set-first-password headings use the tenant brand", () => {
  for (const page of ["verify-otp", "set-first-password"]) {
    const file = path.join(ROOT, "views", `${page}.ejs`);
    const src = fs.readFileSync(file, "utf8");
    assert.ok(!src.includes("FAZ <span>NETWORK</span>"), `${page}: hardcoded FAZ NETWORK heading`);
    const html = ejs.render(src, { brandSettings: tenantBrand, error: "" }, { filename: file });
    assert.ok(html.includes('<h1 class="brand">ridingisp</h1>'), `${page}: tenant brand missing from heading`);
  }
});

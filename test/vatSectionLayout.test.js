"use strict";
// Regression: VAT settings / VAT Return cards must live inside the standard
// main content container, never in the topbar .container-fluid (which sits
// before <main> in document order and used to hide VAT controls under the
// fixed sidebar). Also covers the Customer 360 top action bar cleanup.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const VERSION = "vat-main-content-20261214";

test("VAT cards have explicit hosts inside the standard main content container", () => {
  const admin = read("views/admin.ejs");
  const reports = read("views/reports.ejs");
  const shellOpen = read("views/partials/admin-shell-open.ejs");
  const shellClose = read("views/partials/admin-shell-close.ejs");

  // Legacy SPA shell: topbar .container-fluid -> #dynamicPageContent -> settings panel.
  const topbarIdx = admin.indexOf('class="container-fluid admin-topbar-container');
  const mainIdx = admin.indexOf('<div class="main-content" id="mainContent">');
  const dynamicIdx = admin.indexOf('<div id="dynamicPageContent">');
  const billingIdx = admin.indexOf('id="general-settings-panel-billing"');
  const taxHostIdx = admin.indexOf('id="taxSettingsMount"');
  const smsIdx = admin.indexOf('id="general-settings-panel-sms"');
  assert.ok(topbarIdx !== -1 && mainIdx !== -1 && dynamicIdx !== -1, "legacy admin shell markers");
  assert.ok(topbarIdx < dynamicIdx, "topbar container must stay before dynamic content");
  assert.ok(mainIdx < dynamicIdx && dynamicIdx < billingIdx, "settings panel must be inside main content");
  assert.ok(billingIdx < taxHostIdx && taxHostIdx < smsIdx, "tax settings host must close inside the billing panel");
  assert.match(admin, /id="taxSettingsMount" class="vat-section-mount mt-4" data-vat-section-host="tax-settings"/);
  assert.ok(admin.includes('<script src="/js/i18n.js"></script>'), "admin.ejs keeps the centralized i18n engine");

  // Standalone reports shell: <main class="reports-shell"> -> #content -> VAT host.
  const reportsMainIdx = reports.indexOf('<main class="reports-shell py-2">');
  const reportsTopbarIdx = reports.indexOf('class="container-fluid admin-topbar-container');
  const reportsContentIdx = reports.indexOf('id="content"');
  const vatHostIdx = reports.indexOf('id="vatReturnMount"');
  const reportsMainEndIdx = reports.indexOf("</main>", reportsMainIdx);
  assert.ok(reportsMainIdx !== -1 && reportsContentIdx !== -1 && reportsMainEndIdx !== -1, "reports shell markers");
  assert.ok(reportsMainIdx < reportsContentIdx && reportsContentIdx < vatHostIdx && vatHostIdx < reportsMainEndIdx,
    "VAT Return host must sit inside the reports <main>");
  assert.match(reports, /id="vatReturnMount" class="vat-section-mount mt-4" data-vat-section-host="vat-return"/);
  assert.ok(reports.includes('<script src="/js/i18n.js"></script>'), "reports.ejs keeps the centralized i18n engine");
  assert.ok(reports.includes("kind==='vat-return'"), "VAT Return report route marker stays intact");

  // Shared shell contract remains authoritative for standalone pages.
  assert.ok(shellOpen.includes('class="container-fluid admin-topbar-container'));
  assert.ok(shellOpen.includes('id="adminShellContent"'));
  assert.ok(shellOpen.indexOf('class="container-fluid admin-topbar-container') < shellOpen.indexOf('id="adminShellContent"'));
  assert.ok(shellClose.includes("#adminShellContent") && shellClose.includes(".main-content"));
});

test("tax-settings.js never falls back to a broad first-match host", () => {
  const js = read("public/js/tax-settings.js");
  assert.doesNotMatch(js, /querySelector\("\.admin-view, main, \.container-fluid, body"\)/);
  assert.doesNotMatch(js, /querySelector\([^)]*container-fluid/);
  assert.match(js, /hostFor\("taxSettingsMount"\)/);
  assert.match(js, /hostFor\("vatReturnMount"\)/);
  assert.match(js, /location\.pathname\.startsWith\("\/admin\/settings"\)/);
  assert.ok(js.includes("vat-return\\/?$"), "VAT Return card must be restricted to its own report route");
  assert.match(js, /card\.className = "card border-0 shadow-sm vat-section-card"/);
  assert.match(js, /class="table-responsive"/, "VAT Return table must stay horizontally scrollable");
  assert.match(js, /window\.FazI18n/);
  assert.match(js, /FazI18n\.apply/);
});

test("behavioral: cards append only to their explicit hosts, never body/topbar", () => {
  function runTaxScript(pathname, includeHosts = true) {
    const registry = new Map();
    class El {
      constructor(tag, id) {
        this.tagName = tag;
        this.id = id || "";
        this.innerHTML = "";
        this.textContent = "";
        this.value = "";
        this.href = "";
        this.disabled = false;
        this.children = [];
        this.parentNode = null;
        this.attributes = {};
      }
      appendChild(child) {
        this.children.push(child);
        child.parentNode = this;
        for (const m of String(child.innerHTML || "").matchAll(/\sid="([^"]+)"/g)) {
          const node = new El("div", m[1]);
          node.parentNode = child;
          registry.set(m[1], node);
        }
        return child;
      }
      addEventListener() {}
      setAttribute(key, value) {
        this.attributes[key] = value;
        if (key === "id") { this.id = value; registry.set(value, this); }
      }
      removeAttribute(key) { delete this.attributes[key]; }
      getAttribute(key) { return this.attributes[key]; }
      querySelectorAll() { return []; }
    }
    const body = new El("body");
    const hosts = {
      taxSettingsMount: new El("div", "taxSettingsMount"),
      vatReturnMount: new El("div", "vatReturnMount")
    };
    if (includeHosts) {
      registry.set("taxSettingsMount", hosts.taxSettingsMount);
      registry.set("vatReturnMount", hosts.vatReturnMount);
    }
    const document = {
      readyState: "complete",
      body,
      createElement: (tag) => new El(tag),
      getElementById: (id) => registry.get(id) || null,
      addEventListener: () => {}
    };
    const window = { FazI18n: { t: (_key, fallback) => fallback, apply: () => {} } };
    const sandbox = {
      window,
      document,
      location: { pathname },
      fetch: () => Promise.resolve({ json: () => Promise.resolve({ success: false, rates: [], vatRegistrationNumber: "" }) }),
      MutationObserver: class { observe() {} },
      encodeURIComponent,
      Date,
      Number,
      String,
      Promise,
      console
    };
    vm.runInNewContext(read("public/js/tax-settings.js"), sandbox, { filename: "tax-settings.js" });
    return { hosts, body };
  }

  const settings = runTaxScript("/admin/settings/billing-expiry");
  assert.equal(settings.hosts.taxSettingsMount.children.length, 1);
  assert.equal(settings.hosts.taxSettingsMount.children[0].id, "taxSettingsCard");
  assert.equal(settings.hosts.vatReturnMount.children.length, 0);
  assert.equal(settings.body.children.length, 0);

  // The card is mounted on every settings route but hidden with the billing panel
  // until the SPA switches to Billing & Expiry.
  const otherSettings = runTaxScript("/admin/settings/general");
  assert.equal(otherSettings.hosts.taxSettingsMount.children.length, 1);
  assert.equal(otherSettings.hosts.vatReturnMount.children.length, 0);
  assert.equal(otherSettings.body.children.length, 0);

  for (const pathname of ["/admin/reports/vat-return", "/admin/reports/vat-return/"]) {
    const vat = runTaxScript(pathname);
    assert.equal(vat.hosts.vatReturnMount.children.length, 1, pathname);
    assert.equal(vat.hosts.vatReturnMount.children[0].id, "vatReturnCard", pathname);
    assert.equal(vat.hosts.taxSettingsMount.children.length, 0, pathname);
    assert.equal(vat.body.children.length, 0, pathname);
  }

  for (const pathname of ["/admin/reports/collection", "/admin/dashboard"]) {
    const other = runTaxScript(pathname);
    assert.equal(other.hosts.taxSettingsMount.children.length, 0, pathname);
    assert.equal(other.hosts.vatReturnMount.children.length, 0, pathname);
    assert.equal(other.body.children.length, 0, pathname);
  }

  // Without explicit hosts there is no fallback to body / topbar / first <main>.
  for (const pathname of ["/admin/settings/billing-expiry", "/admin/reports/vat-return"]) {
    const missing = runTaxScript(pathname, false);
    assert.equal(missing.body.children.length, 0, pathname);
  }
});

test("VAT layout CSS is padded, responsive, dark-safe and overflow-safe", () => {
  const css = read("public/css/vat-sections.css");
  for (const needle of [
    ".vat-section-mount", "width: 100%", "max-width: 100%", "min-width: 0",
    "padding: clamp(", "overflow-x: clip", "overflow-y: visible",
    ".vat-section-card > .card-body", ".vat-section-card .table-responsive",
    "@media (max-width: 575.98px)", '[data-theme="dark"]', '[data-bs-theme="dark"]',
    "var(--faz-text", "var(--faz-border"
  ]) {
    assert.ok(css.includes(needle), `missing VAT layout rule: ${needle}`);
  }
  assert.doesNotMatch(css, /background(?:-color)?:\s*#fff\b/i, "no hard-coded white card background");

  for (const file of ["views/admin.ejs", "views/reports.ejs"]) {
    const html = read(file);
    assert.match(html, new RegExp(`/css/vat-sections\\.css\\?v=${VERSION}`), `${file} loads bumped VAT CSS`);
    if (file === "views/admin.ejs") {
      assert.match(html, new RegExp(`/js/tax-settings\\.js\\?v=${VERSION}`), `${file} loads bumped VAT JS`);
    } else {
      assert.doesNotMatch(html, /\/js\/tax-settings\.js/, `${file} does not load unused VAT JS`);
    }
    assert.doesNotMatch(html, /pr3-vat-20261213/, `${file} must not serve the stale VAT JS`);
  }
});

test("VAT UI keeps en/bn parity and centralized i18n wiring", () => {
  const js = read("public/js/tax-settings.js");
  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort(), "locale parity");
  const literalKeys = [
    "tax_settings", "tax_settings_hint", "tax_rate_percent", "tax_inclusive",
    "tax_inclusive_yes", "tax_inclusive_no", "tax_effective_from", "tax_vat_reg_no",
    "tax_save", "vat_return", "vat_month", "vat_load", "vat_collected",
    "vat_paid_expenses", "vat_net_payable"
  ];
  for (const key of literalKeys) {
    assert.ok(en[key] && bn[key] && en[key] !== bn[key], `${key} translated`);
    assert.ok(js.includes(`data-key="${key}"`), `${key} wired to FazI18n`);
  }
  for (const key of ["tax_saved", "vat_load_failed"]) {
    assert.ok(en[key] && bn[key] && en[key] !== bn[key], `${key} translated`);
    assert.ok(js.includes(`"${key}"`), `${key} wired dynamically`);
  }
  // Removing the Customer 360 top-bar buttons must not break the shared dictionary.
  for (const key of ["download_invoice", "email_invoice", "pdf_receipt"]) {
    assert.ok(en[key] && bn[key] && en[key] !== bn[key], `${key} still has en/bn parity`);
  }
  assert.ok(read("views/customer-dashboard.ejs").includes('data-key="download_invoice"'));
});

test("VAT-related admin views and RBAC/tenant guards stay unchanged", () => {
  const server = read("server.js");
  const taxController = read("controllers/taxController.js");
  assert.ok(server.includes('app.get("/admin/reports/vat-return",requireRole(["super_admin","tenant_admin","admin"])'));
  assert.ok(server.includes('app.use("/api/settings",requireRole(["super_admin","tenant_admin"]),settingsRoutes)'));
  assert.ok(server.includes('app.use("/api/reports",requireRole(["super_admin","admin","staff"]),requireStaffReadOnly,reportRoutes)'));
  assert.match(taxController, /tenantIdOf\(req\)/);

  // Exhaustive renderer audit: only the two intended views own VAT mount hosts.
  for (const file of [
    "views/accounts.ejs", "views/billing-plan.ejs", "views/packages.ejs",
    "views/saas-pricing.ejs", "views/customer-profile.ejs",
    "views/partials/admin-shell-open.ejs", "views/partials/admin-shell-close.ejs"
  ]) {
    const src = read(file);
    assert.ok(!src.includes('id="taxSettingsMount"'), `${file} must not duplicate the tax host`);
    assert.ok(!src.includes('id="vatReturnMount"'), `${file} must not duplicate the VAT Return host`);
    assert.ok(!src.includes("taxSettingsCard") && !src.includes("vatReturnCard"), `${file} must not inject VAT cards`);
  }
  // Accounts' "Payable + VAT" metric is a normal label inside its own shell.
  assert.match(read("public/js/accounts.js"), /Payable \+ VAT/);
});

test("Customer 360 removes only redundant top-bar invoice buttons", () => {
  const profile = read("views/customer-profile.ejs");
  for (const removed of ['id="downloadInvoicePdf"', 'id="emailInvoicePdf"', "/invoice/pdf", "/invoice/email"]) {
    assert.ok(!profile.includes(removed), `top bar must not contain ${removed}`);
  }
  for (const kept of [
    'id="syncMikrotik"', 'id="usageRecord"', 'id="kick"', 'id="macLock"',
    'id="macUnlock"', 'id="renew"', 'id="verifyCustomerBtn"', 'id="edit"', 'id="suspend"'
  ]) {
    assert.ok(profile.includes(kept), `top bar keeps ${kept}`);
  }
  assert.match(profile, /class="customer360-action-dock d-flex align-items-center gap-2 flex-wrap"/);
  assert.ok(profile.includes('data-key="pdf_receipt"'), "per-payment PDF Receipt action stays");
  assert.ok(profile.includes('/receipt/pdf"'), "per-payment PDF download link stays");
  assert.ok(profile.includes('data-receipt-kind="payment"'), "per-payment Receipt modal action stays");

  const routerRemote = read("public/js/router-remote.js");
  assert.ok(routerRemote.includes('manageBtn.id = "manageCustomerRouterBtn"'));
  assert.ok(routerRemote.includes("dock.insertBefore(manageWrap, editBtn.nextSibling)"),
    "Manage Customer Router dropdown stays beside Edit Info");
  assert.ok(!routerRemote.includes("dock.insertBefore(tempBtn"),
    "Temp Link button removed from Customer 360 top bar");
  assert.match(read("routes/customerRoutes.js"), /invoice\/email/, "backend email endpoint stays available");
});

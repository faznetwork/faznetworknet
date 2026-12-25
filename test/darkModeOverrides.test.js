const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const tokens = fs.readFileSync(path.join(root, "public/css/faz-tokens.css"), "utf8");
const reports = fs.readFileSync(path.join(root, "views/reports.ejs"), "utf8");
const settings = fs.readFileSync(path.join(root, "views/settings.ejs"), "utf8");

test("dark mode overrides sidebar submenu, lang switcher and drawer footer", () => {
  for (const sel of [
    '.sidebar .submenu',
    '.sidebar .submenu a',
    '.sidebar .submenu a.active',
    '.sidebar .menu-item > .dropdown-toggle',
    '.sidebar .lang-switcher',
    '.sidebar .drawer-account',
  ]) {
    assert.ok(tokens.includes(`html[data-theme="dark"] ${sel}`), `missing dark rule for ${sel}`);
  }
});

test("dark mode overrides cards, tables and inline white backgrounds", () => {
  for (const needle of [
    'html[data-theme="dark"] .card,',
    'html[data-theme="dark"] .modal-content,',
    'html[data-theme="dark"] .table > :not(caption) > * > *,',
    'html[data-theme="dark"] .table-light,',
    '[style*="background:#fff"]:not(.voucher-card)',
    '[style*="background-color:#fff"]:not(.voucher-card)',
    '[style*="background:white"]:not(.voucher-card)',
  ]) {
    assert.ok(tokens.includes(needle), `missing dark rule: ${needle}`);
  }
});

test("dark mode overrides headings, labels and inputs", () => {
  for (const needle of [
    'html[data-theme="dark"] h1,',
    'html[data-theme="dark"] label,',
    'html[data-theme="dark"] .form-label,',
    'html[data-theme="dark"] .form-control,',
    'html[data-theme="dark"] .form-control::placeholder,',
    'html[data-theme="dark"] select option',
  ]) {
    assert.ok(tokens.includes(needle), `missing dark rule: ${needle}`);
  }
});

test("standalone report and settings views load tokens + theme bootstrap", () => {
  for (const [name, src] of [["reports.ejs", reports], ["settings.ejs", settings]]) {
    assert.ok(src.includes('/css/faz-tokens.css?v=polish-20261213'), `${name} links faz-tokens.css`);
    assert.ok(src.includes('localStorage.getItem("faz-theme")'), `${name} has anti-FOUC theme script`);
    assert.ok(src.includes('data-bs-theme'), `${name} sets data-bs-theme`);
  }
  assert.ok(reports.includes("Hind+Siliguri"), "reports.ejs loads Bengali font");
});

test("D1 + D2: zero legacy slate-navy hexes inside [data-theme=\"dark\"] blocks and voucher cards stay untouched", () => {
  const SLATE_HEX = /#(?:0b1220|111827|0f172a|1e293b|334155|475569|64748b|94a3b8|cbd5e1|e2e8f0|f1f5f9|f8fafc)\b/i;

  for (const rel of [
    "public/css/faz-tokens.css",
    "public/css/admin/250-dashboard-overrides.css",
    "views/accounts.ejs",
    "public/css/admin/080-ip-pools.css",
  ]) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    const darkLines = src
      .split(/\r?\n/)
      .filter((line) => line.includes('data-theme="dark"') || (rel === "public/css/admin/250-dashboard-overrides.css" && line.includes("--strip")));
    for (const line of darkLines) {
      const brace = line.indexOf("{");
      if (brace === -1 && !line.trim().startsWith("--")) continue;
      const decl = brace !== -1 ? line.slice(brace) : line;
      assert.doesNotMatch(decl, SLATE_HEX, `${rel} has slate hex in dark rule: ${line.trim()}`);
    }
  }

  const headEjs = fs.readFileSync(path.join(root, "views/admin-sections/010-head.ejs"), "utf8");
  assert.ok(headEjs.includes("prefers-color-scheme: dark") && headEjs.includes("addEventListener"), "010-head.ejs has live matchMedia listener");

  const dashCss = fs.readFileSync(path.join(root, "public/css/admin/250-dashboard-overrides.css"), "utf8");
  assert.ok(dashCss.includes("background: #0d1511;"), "250-dashboard-overrides.css uses Forest-Charcoal");

  const accountsEjs = fs.readFileSync(path.join(root, "views/accounts.ejs"), "utf8");
  assert.ok(accountsEjs.includes("html[data-theme=\"dark\"] #accMetrics.acc-charts {--surface:#121d17;--line:#24382c;--ink:#edf2ee;--muted:#9db3a6}"));

  const ipPoolsCss = fs.readFileSync(path.join(root, "public/css/admin/080-ip-pools.css"), "utf8");
  assert.ok(ipPoolsCss.includes('html[data-theme="dark"] .ipam-shell{background:#0d1511!important'));

  const hotspotToolsCss = fs.readFileSync(path.join(root, "public/css/admin/060-mobile-drawer-and-hotspot-tools.css"), "utf8");
  assert.ok(hotspotToolsCss.includes(".voucher-card.template-basic{background:#fff!important"), "voucher print cards stay white");
});

test("D3: all standalone views synced off darkfix4, no color-scheme:light lock, Forest-Charcoal dark blocks present", () => {
  const SLATE_HEX = /#(?:0b1220|111827|0f172a|1e293b|334155|475569|64748b|94a3b8|cbd5e1|e2e8f0|f1f5f9|f8fafc)\b/i;
  const viewsDir = path.join(root, "views");
  for (const f of fs.readdirSync(viewsDir).filter((x) => x.endsWith(".ejs"))) {
    const src = fs.readFileSync(path.join(viewsDir, f), "utf8");
    assert.ok(!src.includes("darkfix4-"), `${f} still has stale darkfix4- link`);
  }

  for (const rel of ["views/index.ejs", "views/saas-pricing.ejs"]) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    assert.doesNotMatch(src, /:root\{color-scheme:\s*light/i, `${rel} has forced :root color-scheme:light`);
  }

  for (const rel of [
    "views/index.ejs",
    "views/saas-pricing.ejs",
    "views/portal.ejs",
    "views/customer-dashboard.ejs",
    "views/customer-profile.ejs",
    "views/reseller-login.ejs",
    "public/css/reseller-workspace.css",
  ]) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    assert.ok(src.includes('html[data-theme="dark"]') && src.includes("#0d1511") && src.includes("#121d17"), `${rel} missing Forest-Charcoal dark rules`);
    const darkLines = src.split(/\r?\n/).filter((line) => line.includes('data-theme="dark"') && line.includes("{"));
    for (const line of darkLines) {
      const decl = line.slice(line.indexOf("{"));
      assert.doesNotMatch(decl, SLATE_HEX, `${rel} has slate hex in dark rule: ${line.trim()}`);
    }
  }

  const mcCss = fs.readFileSync(path.join(root, "public/css/admin/170-mobile-customer-cards.css"), "utf8");
  assert.ok(mcCss.includes('html[data-theme="dark"] #view-customer-filter .mc-session-status.is-online'));
  assert.ok(mcCss.includes('html[data-theme="dark"] #view-customer-filter .mc-actions .mc-sync'));
  assert.ok(mcCss.includes('html[data-theme="dark"] #view-customer-filter .mc-actions .mc-view'));
  assert.ok(mcCss.includes("border-top-color: #24382c !important"));
});

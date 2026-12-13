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
    assert.ok(src.includes('/css/faz-tokens.css?v=darkfix4-20261213'), `${name} links faz-tokens.css`);
    assert.ok(src.includes('localStorage.getItem("faz-theme")'), `${name} has anti-FOUC theme script`);
    assert.ok(src.includes('data-bs-theme'), `${name} sets data-bs-theme`);
  }
  assert.ok(reports.includes("Hind+Siliguri"), "reports.ejs loads Bengali font");
});

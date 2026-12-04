"use strict";
// Brand logo display (built 2026-12-04): the uploaded logo renders in a
// prominent 150x100 box (width 150px, height 100px, object-fit contain) in the
// sidebar, the topbar, and the login / reseller-login / reports headers — the
// same size everywhere, so it can be judged on the local server. The sidebar
// header is tall enough for the 100px logo instead of shrinking it.
// Exception (2026-12-04): the PUBLIC homepage header (views/index.ejs) uses a
// 130x100 box (width 130px, height 100px) per the user — the 150x100 sizes
// above are untouched.
// - The brand name text lives in .brand-name-text inside a .brand-lockup;
//   .brand-has-logo (rendered server-side when a logo URL exists) hides it,
//   and the img onerror hides the broken img and drops the class so the text
//   comes back as the fallback. The text is never deleted from the markup.
// - uploadBrandImage hides the text live on a logo upload (adds
//   brand-has-logo to the sidebar + topbar lockups, creates the topbar img
//   when the page was rendered without one) and uses the shared class.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const admin = fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8");
const login = fs.readFileSync(path.join(__dirname, "..", "views", "login.ejs"), "utf8");
const resellerLogin = fs.readFileSync(path.join(__dirname, "..", "views", "reseller-login.ejs"), "utf8");
const reports = fs.readFileSync(path.join(__dirname, "..", "views", "reports.ejs"), "utf8");
const index = fs.readFileSync(path.join(__dirname, "..", "views", "index.ejs"), "utf8");

const ONERROR = `onerror="this.style.display='none';this.closest('.brand-lockup').classList.remove('brand-has-logo')"`;
function count(haystack, needle) { return haystack.split(needle).length - 1; }

test("sidebar + topbar logo is 150x100 via one shared class, not the old tiny inline sizes", () => {
  assert.ok(admin.includes(".brand-logo-img{width:150px;height:100px;object-fit:contain}"), "shared .brand-logo-img rule is 150x100 / contain");
  assert.doesNotMatch(admin, /max-height:30px;max-width:100px/, "old 30px sidebar sizing is gone");
  assert.doesNotMatch(admin, /max-height:24px;max-width:96px/, "old 24px topbar sizing is gone");
  assert.doesNotMatch(admin, /height:64px;width:auto;max-width:220px/, "superseded 64px sizing is gone");
  assert.equal(count(admin, '<img class="brand-logo-img" src="<%= brandSettings.logo_url %>"'), 2, "sidebar + topbar imgs both use the shared class");
});

test("sidebar header is tall enough for the 100px logo", () => {
  assert.match(admin, /\.sidebar-header \{\r?\n\s*flex: 0 0 auto;\r?\n\s*min-height: 124px;/, "mobile sidebar header min-height is 124px (100px logo + 12px padding)");
});

test("brand name text hides when the logo is present and returns on img error (admin)", () => {
  assert.ok(admin.includes(".brand-has-logo .brand-name-text{display:none}"), "hide rule exists");
  assert.ok(admin.includes('<span data-key="brand" class="brand-lockup d-inline-flex align-items-center gap-2<% if (brandSettings && brandSettings.logo_url) { %> brand-has-logo<% } %>">'), "sidebar lockup gets brand-has-logo when a logo URL exists");
  assert.ok(admin.includes('<span class="admin-topbar-brand brand-lockup d-flex align-items-center gap-2<% if (brandSettings && brandSettings.logo_url) { %> brand-has-logo<% } %>">'), "topbar lockup gets brand-has-logo when a logo URL exists");
  assert.equal(count(admin, '<span class="brand-name-text"><%= brandSettings.company_name || "FAZ NETWORK" %></span>'), 2, "sidebar + topbar brand text is wrapped in .brand-name-text");
  assert.equal(count(admin, ONERROR), 2, "sidebar + topbar imgs both carry the onerror fallback");
  assert.ok(admin.includes('<%= brandSettings.company_name || "FAZ NETWORK" %>'), "fallback text is still rendered, never deleted");
});

test("login header shows a 150x100 logo and hides the name while it loads", () => {
  assert.ok(login.includes(".brand-logo-img{width:150px;height:100px;object-fit:contain}"), "login logo rule is 150x100 / contain");
  assert.ok(login.includes(".brand-has-logo .brand-name-text{display:none}"), "login hide rule exists");
  assert.ok(login.includes('<div class="text-center brand-lockup<%= brand.logo_url ? \' brand-has-logo\' : \'\' %>">'), "login lockup gets brand-has-logo when a logo URL exists");
  assert.ok(login.includes('<img src="<%= brand.logo_url %>" alt="" class="brand-logo-img mx-auto mb-3"'), "login img uses the shared class");
  assert.ok(login.includes('<div class="brand-name-text text-3xl font-black"><%= brandName %></div>'), "login brand name is wrapped in .brand-name-text");
  assert.equal(count(login, ONERROR), 1, "login img carries the onerror fallback");
});

test("reseller login header shows a 150x100 logo and hides the name while it loads", () => {
  assert.ok(resellerLogin.includes(".brand-logo-img{width:150px;height:100px;object-fit:contain;margin-bottom:12px}"), "reseller logo rule is 150x100 / contain");
  assert.ok(resellerLogin.includes(".brand-has-logo .brand-name-text{display:none}"), "reseller hide rule exists");
  assert.ok(resellerLogin.includes('<main class="brand-lockup<%= brand.logo_url ? \' brand-has-logo\' : \'\' %>">'), "reseller lockup gets brand-has-logo when a logo URL exists");
  assert.ok(resellerLogin.includes('<img src="<%= brand.logo_url %>" alt="" class="brand-logo-img"'), "reseller img uses the shared class");
  assert.ok(resellerLogin.includes('<h1 class="brand-name-text"><%= brandName %></h1>'), "reseller brand name is wrapped in .brand-name-text");
  assert.equal(count(resellerLogin, ONERROR), 1, "reseller img carries the onerror fallback");
});

test("reports header shows a 150x100 logo and hides the name while it loads", () => {
  assert.ok(reports.includes(".brand-logo-img{width:150px;height:100px;object-fit:contain}"), "reports logo rule is 150x100 / contain");
  assert.ok(reports.includes(".brand-has-logo .brand-name-text{display:none}"), "reports hide rule exists");
  assert.ok(reports.includes('<div class="fw-bold fs-4 brand-lockup<% if (brand.logo_url) { %> brand-has-logo<% } %>">'), "reports lockup gets brand-has-logo when a logo URL exists");
  assert.ok(reports.includes('<img src="<%= brand.logo_url %>" alt="" class="brand-logo-img me-2"'), "reports img uses the shared class");
  assert.ok(reports.includes('<span class="brand-name-text"><%= brandName %></span>'), "reports brand name is wrapped in .brand-name-text");
  assert.ok(reports.includes("bi-bar-chart-line"), "no-logo fallback icon is still rendered");
  assert.equal(count(reports, ONERROR), 1, "reports img carries the onerror fallback");
});

test("logo upload hides the brand text live and creates the topbar img when missing", () => {
  assert.ok(admin.includes("topbar.classList.add('brand-has-logo')"), "upload adds brand-has-logo to the topbar lockup");
  assert.ok(admin.includes("brandSpan.classList.add('brand-has-logo')"), "upload adds brand-has-logo to the sidebar lockup");
  assert.ok(admin.includes("topbar.prepend(t)"), "upload creates the topbar img when the page was rendered without one");
  assert.ok(admin.includes("img.className='brand-logo-img'"), "upload-created imgs use the shared 150x100 class");
  assert.doesNotMatch(admin, /img\.style\.cssText='max-height:30px;max-width:100px;object-fit:contain'/, "upload no longer creates a tiny 30px img");
});

test("public homepage header logo is 130x100 with lockup/hide/onerror", () => {
  assert.ok(index.includes(".brand-logo-img{width:130px;height:100px;object-fit:contain}"), "homepage logo rule is 130x100 / contain");
  assert.ok(index.includes(".brand-has-logo .brand-name-text{display:none}"), "homepage hide rule exists");
  assert.ok(index.includes("header .mx-auto{min-height:132px}"), "homepage header is tall enough for the 100px logo (100px + py-4)");
  assert.ok(index.includes('<a href="/" class="brand-word brand-lockup text-2xl font-black tracking-tight flex items-center gap-2<% if (brand.logo_url) { %> brand-has-logo<% } %>">'), "homepage lockup gets brand-has-logo when a logo URL exists");
  assert.ok(index.includes('<img src="<%= esc(brand.logo_url) %>" alt="" class="brand-logo-img"'), "homepage img uses the 130x100 class");
  assert.doesNotMatch(index, /max-h-10 max-w-36/, "old tiny 40px homepage logo sizing is gone");
  assert.ok(index.includes('<span class="brand-name-text"><%= esc(brandName) %></span>'), "homepage brand name is wrapped in .brand-name-text");
  assert.equal(count(index, ONERROR), 1, "homepage img carries the onerror fallback");
  assert.ok(index.includes("<%= esc(brandName) %>"), "fallback text is still rendered, never deleted");
});

"use strict";
// Brand logo display (built 2026-12-04, fixed 2026-12-04): the uploaded logo
// renders in a uniform 130x100 box (width 130px, height 100px, object-fit
// contain) in the sidebar and the login / reseller-login / reports headers,
// and in the public homepage header (views/index.ejs) — the same size
// everywhere, per the user ("sob jaygay soman"). The sidebar header is tall
// enough for the 100px logo instead of shrinking it.
// - The brand name text lives in .brand-name-text inside a .brand-lockup;
//   .brand-has-logo (rendered server-side when a logo URL exists) hides it,
//   and the img onerror hides the broken img and drops the class so the text
//   comes back as the fallback. The text is never deleted from the markup.
// - REGRESSION (2026-12-04): the sidebar brand span used to carry
//   data-key="brand", and updateLanguage() sets innerText on every [data-key]
//   element — so on every page load it WIPED the logo <img> out of the DOM
//   and only "FAZ NETWORK" text remained (live on faznetwork.com). The brand
//   name is dynamic from settings (company_name), not translatable, so the
//   sidebar lockup must carry NO data-key at all.
// - The admin topbar has NO logo img (it belongs in the sidebar only): the
//   topbar shows the small 9px emerald brand text + page title. uploadBrandImage
//   updates only the sidebar img, never a topbar img.
// - Landing header (index.ejs): desktop 130x100 logo with a compact header
//   (116px); on mobile the logo shrinks to 64px and a hamburger button toggles
//   the nav + CTAs, so the header fits at ~390px.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
const login = fs.readFileSync(path.join(__dirname, "..", "views", "login.ejs"), "utf8");
const resellerLogin = fs.readFileSync(path.join(__dirname, "..", "views", "reseller-login.ejs"), "utf8");
const reports = fs.readFileSync(path.join(__dirname, "..", "views", "reports.ejs"), "utf8");
const index = (fs.readFileSync(path.join(__dirname, "..", "views", "index.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-header.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-footer.ejs"), "utf8"));
const i18nHelper = fs.readFileSync(path.join(__dirname, "..", "public", "js", "i18n.js"), "utf8");

const ONERROR = `onerror="this.style.display='none';this.closest('.brand-lockup').classList.remove('brand-has-logo')"`;
function count(haystack, needle) { return haystack.split(needle).length - 1; }

test("sidebar logo is 130x100 via one shared class; topbar has no logo img", () => {
  assert.ok(admin.includes(".brand-logo-img{width:130px;height:100px;object-fit:contain}"), "shared .brand-logo-img rule is 130x100 / contain");
  assert.doesNotMatch(admin, /\.brand-logo-img\{width:150px/, "old 150px rule is gone");
  assert.doesNotMatch(admin, /max-height:30px;max-width:100px/, "old 30px sidebar sizing is gone");
  assert.doesNotMatch(admin, /max-height:24px;max-width:96px/, "old 24px topbar sizing is gone");
  assert.doesNotMatch(admin, /height:64px;width:auto;max-width:220px/, "superseded 64px sizing is gone");
  assert.equal(count(admin, '<img class="brand-logo-img" src="<%= brandSettings.logo_url %>"'), 1, "only the sidebar img uses the shared class (topbar has no img)");
  assert.ok(admin.includes('<span class="admin-topbar-brand"><span class="brand-name-text">'), "topbar is plain brand text only, no img slot");
  assert.doesNotMatch(admin, /admin-topbar-brand brand-lockup/, "topbar carries no brand-lockup / brand-has-logo");
  assert.doesNotMatch(admin, /admin-topbar-brand[^<]*<img/, "no logo img inside the topbar brand span");
});

test("sidebar header is tall enough for the 100px logo", () => {
  assert.match(admin, /\.sidebar-header \{\r?\n\s*flex: 0 0 auto;\r?\n\s*min-height: 124px;/, "mobile sidebar header min-height is 124px (100px logo + 12px padding)");
});

test("sidebar logo survives updateLanguage: the brand lockup has no data-key", () => {
  assert.equal(count(admin, 'data-key="brand"'), 0, "no data-key=\"brand\" anywhere in admin.ejs, so updateLanguage can never select the brand lockup");
  assert.ok(admin.includes('<span class="brand-lockup d-inline-flex align-items-center gap-2<% if (brandSettings && brandSettings.logo_url) { %> brand-has-logo<% } %>">'), "sidebar lockup has no data-key attribute");
  assert.ok(admin.includes("window.FazI18n.setLang"), "admin updateLanguage delegates to the centralized FazI18n engine");
  assert.ok(i18nHelper.includes('document.querySelectorAll("[data-key], [data-placeholder-key], [data-i18n-title]")'), "centralized engine only rewrites [data-key] elements, never the brand lockup");
  assert.doesNotMatch(admin, /<span[^>]*data-key="brand"[^>]*>\s*<% if \(brandSettings && brandSettings\.logo_url\)/, "no data-key on any element wrapping a logo img");
  assert.equal(count(login, 'data-key="brand"'), 0, "login brand lockup has no data-key either");
  assert.equal(count(reports, 'data-key="brand"'), 0, "reports brand lockup has no data-key either");
  assert.equal(count(index, 'data-key="brand"'), 0, "homepage brand lockup has no data-key either");
});

test("brand name text hides when the logo is present and returns on img error (admin sidebar)", () => {
  assert.ok(admin.includes(".brand-has-logo .brand-name-text{display:none}"), "hide rule exists");
  assert.ok(admin.includes('<span class="brand-lockup d-inline-flex align-items-center gap-2<% if (brandSettings && brandSettings.logo_url) { %> brand-has-logo<% } %>">'), "sidebar lockup gets brand-has-logo when a logo URL exists");
  assert.equal(count(admin, '<span class="brand-name-text"><%= brandSettings.company_name || "FAZ NETWORK" %></span>'), 2, "sidebar + topbar brand text is wrapped in .brand-name-text");
  assert.equal(count(admin, ONERROR), 1, "only the sidebar img carries the onerror fallback (topbar has no img)");
  assert.ok(admin.includes('<%= brandSettings.company_name || "FAZ NETWORK" %>'), "fallback text is still rendered, never deleted");
});

test("logo upload updates only the sidebar img, never a topbar img", () => {
  assert.ok(admin.includes("brandSpan.classList.add('brand-has-logo')"), "upload adds brand-has-logo to the sidebar lockup");
  assert.ok(admin.includes("document.querySelector('.sidebar-header .brand-lockup')"), "upload finds the sidebar lockup by its header, not by data-key");
  assert.doesNotMatch(admin, /document\.querySelector\('\.admin-topbar-brand'\)/, "upload never touches the topbar brand span");
  assert.doesNotMatch(admin, /topbar\.classList\.add\('brand-has-logo'\)/, "upload never adds brand-has-logo to the topbar");
  assert.doesNotMatch(admin, /topbar\.prepend\(t\)/, "upload never creates a topbar img");
  assert.ok(admin.includes("img.className='brand-logo-img'"), "upload-created sidebar img uses the shared 130x100 class");
  assert.doesNotMatch(admin, /img\.style\.cssText='max-height:30px;max-width:100px;object-fit:contain'/, "upload no longer creates a tiny 30px img");
});

test("login header shows a 130x100 logo and hides the name while it loads", () => {
  assert.ok(login.includes(".brand-logo-img{width:130px;height:100px;object-fit:contain}"), "login logo rule is 130x100 / contain");
  assert.ok(login.includes(".brand-has-logo .brand-name-text{display:none}"), "login hide rule exists");
  assert.ok(login.includes('<div class="text-center brand-lockup<%= brand.logo_url ? \' brand-has-logo\' : \'\' %>">'), "login lockup gets brand-has-logo when a logo URL exists");
  assert.ok(login.includes('<img src="<%= brand.logo_url %>" alt="" class="brand-logo-img mx-auto mb-3"'), "login img uses the shared class");
  assert.ok(login.includes('<div class="brand-name-text text-3xl font-black"><%= brandName %></div>'), "login brand name is wrapped in .brand-name-text");
  assert.equal(count(login, ONERROR), 1, "login img carries the onerror fallback");
});

test("reseller login header shows a 130x100 logo and hides the name while it loads", () => {
  assert.ok(resellerLogin.includes(".brand-logo-img{width:130px;height:100px;object-fit:contain;margin-bottom:12px}"), "reseller logo rule is 130x100 / contain");
  assert.ok(resellerLogin.includes(".brand-has-logo .brand-name-text{display:none}"), "reseller hide rule exists");
  assert.ok(resellerLogin.includes('<main class="brand-lockup<%= brand.logo_url ? \' brand-has-logo\' : \'\' %>">'), "reseller lockup gets brand-has-logo when a logo URL exists");
  assert.ok(resellerLogin.includes('<img src="<%= brand.logo_url %>" alt="" class="brand-logo-img"'), "reseller img uses the shared class");
  assert.ok(resellerLogin.includes('<h1 class="brand-name-text"><%= brandName %></h1>'), "reseller brand name is wrapped in .brand-name-text");
  assert.equal(count(resellerLogin, ONERROR), 1, "reseller img carries the onerror fallback");
});

test("reports header shows a 130x100 logo and hides the name while it loads", () => {
  assert.ok(reports.includes(".brand-logo-img{width:130px;height:100px;object-fit:contain}"), "reports logo rule is 130x100 / contain");
  assert.ok(reports.includes(".brand-has-logo .brand-name-text{display:none}"), "reports hide rule exists");
  assert.ok(reports.includes('<div class="fw-bold fs-4 brand-lockup<% if (brand.logo_url) { %> brand-has-logo<% } %>">'), "reports lockup gets brand-has-logo when a logo URL exists");
  assert.ok(reports.includes('<img src="<%= brand.logo_url %>" alt="" class="brand-logo-img me-2"'), "reports img uses the shared class");
  assert.ok(reports.includes('<span class="brand-name-text"><%= brandName %></span>'), "reports brand name is wrapped in .brand-name-text");
  assert.ok(reports.includes("bi-bar-chart-line"), "no-logo fallback icon is still rendered");
  assert.equal(count(reports, ONERROR), 1, "reports img carries the onerror fallback");
});

test("public homepage header logo is 130x100 with lockup/hide/onerror", () => {
  assert.ok(index.includes(".brand-logo-img{width:130px;height:100px;object-fit:contain}"), "homepage logo rule is 130x100 / contain");
  assert.ok(index.includes(".brand-has-logo .brand-name-text{display:none}"), "homepage hide rule exists");
  assert.ok(index.includes("header .mx-auto{min-height:116px}"), "desktop header is compact for the 100px logo (100px + py-2)");
  assert.doesNotMatch(index, /header \.mx-auto\{min-height:132px\}/, "old 132px desktop header height is gone");
  assert.ok(index.includes('<a href="/" class="brand-word brand-lockup text-2xl font-black tracking-tight flex items-center gap-2<% if (brand.logo_url) { %> brand-has-logo<% } %>">'), "homepage lockup gets brand-has-logo when a logo URL exists");
  assert.ok(index.includes('<img src="<%= esc(brand.logo_url) %>" alt="" class="brand-logo-img"'), "homepage img uses the 130x100 class");
  assert.doesNotMatch(index, /max-h-10 max-w-36/, "old tiny 40px homepage logo sizing is gone");
  assert.ok(index.includes('<span class="brand-name-text"><%= esc(brandName) %></span>'), "homepage brand name is wrapped in .brand-name-text");
  assert.equal(count(index, ONERROR), 1, "homepage img carries the onerror fallback");
  assert.ok(index.includes("<%= esc(brandName) %>"), "fallback text is still rendered, never deleted");
});

test("landing header is mobile friendly: hamburger toggles nav + CTAs, logo shrinks on small screens", () => {
  assert.ok(index.includes('id="mobileNavToggle"'), "hamburger button exists");
  assert.ok(index.includes('aria-controls="landingNav"'), "hamburger controls the nav");
  assert.ok(index.includes('md:hidden'), "hamburger is hidden on desktop");
  assert.ok(index.includes('id="landingNav"'), "nav has an id the hamburger can toggle");
  assert.ok(index.includes('id="landingCtas"'), "CTA row has an id so it can join the mobile menu");
  assert.ok(index.includes("mobile-nav-open"), "toggle class exists");
  assert.ok(index.includes("getElementById('mobileNavToggle')"), "toggle script wires the hamburger button");
  assert.ok(index.includes("@media(max-width:767px){header .mx-auto{min-height:0}.brand-logo-img{height:64px;width:auto;max-width:110px}}"), "mobile media query shrinks the logo to 64px and drops the forced header height");
  assert.doesNotMatch(index, /header nav\.hidden\{display:flex!important;order:3/, "old forced-visible mobile nav row is gone");
  assert.ok(index.includes("header.mobile-nav-open #landingNav{display:flex!important"), "nav shows only when the hamburger opens it");
  assert.ok(index.includes("header.mobile-nav-open #landingCtas{display:flex!important"), "CTAs show only when the hamburger opens the menu");
});

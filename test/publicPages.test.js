"use strict";
// P0 #2/#3: public information pages, footer/BTRC, jargon removal,
// /self-care redirect, legacy /login.html redirect, and SEO.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ejs = require("ejs");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

const BRAND = {
  company_name: "FAZ NETWORK",
  logo_url: "/api/brand-media/logo",
  favicon_url: "/api/brand-media/favicon",
  support_phone: "01339932887",
  whatsapp_number: "8801339932887",
  office_address: "Maligaon, Sarkar Para, Atwari, Panchagarh",
  support_hours: "09:00 AM – 06:00 PM (7 Days a Week / Daily)",
  btrc_license_number: "TEST-BTRC-123",
  footer_copyright: "© {year} {company_name}. All Rights Reserved.",
};

const PAGES = [
  { view: "about", heading: "About Us", file: "views/about.ejs" },
  { view: "coverage", heading: "Coverage Area", file: "views/coverage.ejs" },
  { view: "contact", heading: "Contact & Support", file: "views/contact.ejs" },
  { view: "privacy", heading: "Privacy Policy", file: "views/privacy.ejs" },
  { view: "terms", heading: "Terms & Conditions", file: "views/terms.ejs" },
  { view: "refund", heading: "Refund & Cancellation Policy", file: "views/refund.ejs" },
  { view: "packages", heading: "Packages", file: "views/packages.ejs" },
  { view: "support", heading: "Support", file: "views/support.ejs" },
  { view: "network", heading: "Network", file: "views/network.ejs" },
  { view: "compliance", heading: "Compliance", file: "views/compliance.ejs" },
];

const FOOTER_LINKS = ["/about", "/coverage", "/network", "/contact", "/privacy", "/terms", "/compliance", "/refund", "/self-care"];

const JARGON = [
  "PPPoE Home Fiber",
  "PPPoE Subscriber",
  "PPPoE username",
  "Your PPPoE password",
  "RouterOS device MAC",
  "Connected to MikroTik",
  "PPPoE Broadband Bill Payment",
  "PPPoE Subscriber Username",
  "renew your PPPoE line",
];

function render(view, locals) {
  return ejs.render(read("views/" + view + ".ejs"), {
    brandSettings: BRAND,
    ...locals,
  }, { filename: path.join(root, "views", view + ".ejs") });
}

test("new public pages render with their headings, footer links and BTRC licence", () => {
  for (const page of PAGES) {
    const locals = page.view === "coverage"
      ? { areas: [{ name: "Dhanmondi", href: "/new-connection?area=Dhanmondi" }], areasJson: '["Dhanmondi"]' }
      : {};
    const html = render(page.view, locals);
    assert.ok(html.includes(page.heading), page.view + " is missing its heading");
    for (const link of FOOTER_LINKS) {
      assert.ok(html.includes('href="' + link + '"'), page.view + " footer is missing " + link);
    }
    assert.ok(html.includes("BTRC Licence: TEST-BTRC-123"), page.view + " footer must show the BTRC licence when configured");
    assert.ok(html.includes("#f3f5f8"), page.view + " must use the slate-stone page background");
    assert.ok(!html.includes("#070b14"), page.view + " must not reintroduce the dark background");
    // Starlink is a customer-facing service named on the network page, not internal jargon.
    const pageJargon = page.view === "network"
      ? ["PPPoE", "RouterOS", "MikroTik", "Dual-WAN"]
      : ["PPPoE", "RouterOS", "MikroTik", "Dual-WAN", "Starlink"];
    for (const jargon of pageJargon) {
      assert.ok(!html.includes(jargon), page.view + " exposes internal jargon: " + jargon);
    }
  }
});

test("footer hides the BTRC licence line when no licence is configured", () => {
  const noBtrc = { ...BRAND, btrc_license_number: "" };
  const html = ejs.render(read("views/about.ejs"), { brandSettings: noBtrc }, { filename: path.join(root, "views", "about.ejs") });
  assert.ok(!html.includes("BTRC Licence:"), "BTRC line must not render without a licence number");
});

test("coverage renders exactly the areas from the database and no invented area", async () => {
  const db = require("../db");
  const controller = require("../controllers/publicPagesController");
  const originalQuery = db.query;
  db.query = async (sql) => {
    assert.ok(String(sql).includes("area_zone"), "coverage must read areas from customers.area_zone");
    assert.ok(String(sql).includes("connection_requests"), "coverage must also read areas from connection_requests");
    return { rows: [{ area: "Dhanmondi" }, { area: "Uttara" }] };
  };
  let captured = null;
  const res = { render(view, locals) { captured = { view, locals }; } };
  try {
    await controller.renderCoverage({}, res);
  } finally {
    db.query = originalQuery;
  }
  assert.equal(captured.view, "coverage");
  assert.deepEqual(captured.locals.areas.map((a) => a.name), ["Dhanmondi", "Uttara"]);
  assert.equal(captured.locals.areas[0].href, "/new-connection?area=Dhanmondi");
  const html = render("coverage", captured.locals);
  assert.ok(html.includes("Dhanmondi"));
  assert.ok(html.includes("Uttara"));
  assert.ok(html.includes('href="/new-connection?area=Dhanmondi"'));
  assert.ok(html.includes('id="coverageCheckInput"'));
  assert.ok(!html.includes("Banani"), "coverage must not invent areas");
  assert.ok(!html.includes("Mirpur"), "coverage must not invent areas");
});

test("coverage shows an honest empty state when the database has no areas", async () => {
  const db = require("../db");
  const controller = require("../controllers/publicPagesController");
  const originalQuery = db.query;
  db.query = async () => ({ rows: [] });
  let captured = null;
  const res = { render(view, locals) { captured = { view, locals }; } };
  try {
    await controller.renderCoverage({}, res);
  } finally {
    db.query = originalQuery;
  }
  assert.deepEqual(captured.locals.areas, []);
  const html = render("coverage", captured.locals);
  assert.ok(html.includes("No published area list yet"));
  assert.ok(html.includes('href="/new-connection"'));
  assert.ok(!html.includes("Dhanmondi"));
});

test("public page controllers render their views", () => {
  const controller = require("../controllers/publicPagesController");
  for (const [fn, view] of [
    ["renderAbout", "about"],
    ["renderContact", "contact"],
    ["renderPrivacy", "privacy"],
    ["renderTerms", "terms"],
    ["renderRefund", "refund"],
    ["renderSupport", "support"],
    ["renderNetwork", "network"],
  ]) {
    let captured = null;
    controller[fn]({}, { render(v, locals) { captured = { view: v, locals }; } });
    assert.equal(captured.view, view, fn + " must render " + view);
    assert.ok(String(captured.locals.title).length > 0);
  }
});

test("new-connection prefills the area from ?area", async () => {
  const db = require("../db");
  const controller = require("../controllers/connectionRequestController");
  const originalQuery = db.query;
  const PACKAGES = [
    { id: 1, plan_name: "Home 500", profile_name: "Home 500", rate_limit: "45 Mbps", price: 500, duration_months: 1 },
  ];
  db.query = async (sql) => {
    if (String(sql).startsWith("SELECT id,plan_name")) return { rows: PACKAGES };
    throw new Error("unexpected query: " + sql);
  };
  let captured = null;
  const res = { render(view, locals) { captured = { view, locals }; } };
  try {
    await controller.renderNewConnectionPage({ query: { area: "Dhanmondi" } }, res);
  } finally {
    db.query = originalQuery;
  }
  assert.equal(captured.view, "new-connection");
  assert.equal(captured.locals.selectedArea, "Dhanmondi");
  const html = ejs.render(read("views/new-connection.ejs"), {
    brandSettings: BRAND,
    packages: PACKAGES,
    selectedPackage: "",
    selectedArea: captured.locals.selectedArea,
    helpline: "01339932887",
    error: null,
    success: null,
  }, { filename: path.join(root, "views", "new-connection.ejs") });
  assert.ok(html.includes('id="reqArea"'), "area input must exist");
  assert.ok(html.includes('value="Dhanmondi"'), "area input must be prefilled from ?area");
});

test("routes are wired: public pages, /self-care redirect, /login.html redirect before static", () => {
  const server = read("server.js");
  for (const route of ["/about", "/coverage", "/contact", "/privacy", "/terms", "/refund", "/packages", "/support", "/network", "/compliance"]) {
    assert.ok(server.includes('app.get("' + route + '",publicPagesController.render'), "missing route " + route);
  }
  assert.ok(server.includes('app.get("/self-care",(req,res)=>res.redirect(302,"/customer/dashboard"))'));
  assert.ok(server.includes('app.get("/login.html",(req,res)=>{const q=req.originalUrl.indexOf("?");res.redirect(302,"/portal"+(q>=0?req.originalUrl.slice(q):""));});'),
    "/login.html must redirect to /portal with the query string preserved");
  const loginRedirectAt = server.indexOf('app.get("/login.html"');
  const staticAt = server.indexOf("express.static(");
  assert.ok(loginRedirectAt > 0 && staticAt > 0 && loginRedirectAt < staticAt,
    "/login.html redirect must be registered BEFORE express.static so the stale page is never served");
  assert.ok(server.includes('require("./controllers/publicPagesController")'));
});

test("homepage header drops the redundant Self-Care link; footer keeps it", () => {
  const index = (read("views/index.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-header.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-footer.ejs"), "utf8"));
  for (const link of FOOTER_LINKS) {
    assert.ok(index.includes('href="' + link + '"'), "homepage footer is missing " + link);
  }
  assert.ok(index.includes("BTRC Licence:"));
  assert.ok(index.includes("<% if(safeBtrc){ %>"), "BTRC line must be conditional on safeBtrc");
  // The header nav used to carry both a "Self-Care" link and the "Customer
  // Login" button; both lead to the same dashboard, so the nav link is gone.
  const navStart = index.indexOf('id="landingNav"');
  const navEnd = index.indexOf("</nav>", navStart);
  assert.ok(navStart !== -1 && navEnd !== -1, "homepage must have the landingNav block");
  const nav = index.slice(navStart, navEnd);
  assert.ok(!nav.includes('href="/self-care"'), "homepage header nav must not repeat the redundant Self-Care link (Customer Login covers it)");
  assert.ok(index.includes('<a class="hover:text-white" href="/self-care">Self-Care</a>'), "homepage footer Quick Links must still link Self-Care");
  assert.ok(!index.includes('<h3 class="font-black">Terms</h3><p class="mt-3 text-sm text-slate-500">Service terms, fair-use policies'),
    "plain-text Terms column must be replaced by links");
});

test("homepage SEO tags are present", () => {
  const index = (read("views/index.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-header.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-footer.ejs"), "utf8"));
  assert.ok(index.includes('rel="icon"'), "favicon link missing");
  assert.ok(index.includes("/favicon.ico"), "favicon must come from brand settings");
  assert.ok(index.includes('property="og:title"'));
  assert.ok(index.includes('property="og:description"'));
  assert.ok(index.includes('property="og:type" content="website"'));
  assert.ok(index.includes('property="og:url" content="<%= safeCanonicalUrl %>/">'), "og:url must use the tenant-aware canonical URL");
  assert.ok(index.includes('name="twitter:card" content="summary_large_image"'));
  assert.ok(index.includes('rel="canonical" href="<%= safeCanonicalUrl %>/">'), "canonical must use the tenant-aware canonical URL");
  assert.ok(!index.includes('https://faznetwork.com/'), "homepage SEO tags must not hardcode the root host");
});

test("robots.txt and sitemap.xml list the real public pages only", () => {
  const robots = read("public/robots.txt");
  for (const rule of ["Disallow: /admin/", "Disallow: /api/", "Disallow: /login", "Disallow: /reseller/"]) {
    assert.ok(robots.includes(rule), "robots.txt is missing " + rule);
  }
  const sitemap = read("public/sitemap.xml");
  for (const page of ["https://faznetwork.com/", "https://faznetwork.com/about", "https://faznetwork.com/coverage",
    "https://faznetwork.com/contact", "https://faznetwork.com/privacy", "https://faznetwork.com/terms",
    "https://faznetwork.com/refund", "https://faznetwork.com/new-connection",
    "https://faznetwork.com/portal", "https://faznetwork.com/payment", "https://faznetwork.com/packages",
    "https://faznetwork.com/network", "https://faznetwork.com/support", "https://faznetwork.com/compliance"]) {
    assert.ok(sitemap.includes("<loc>" + page + "</loc>"), "sitemap is missing " + page);
  }
  assert.ok(!sitemap.includes("/self-care"), "sitemap must not list the /self-care redirect");
  assert.ok(!sitemap.includes("login.html"), "sitemap must not list login.html");
  assert.equal((sitemap.match(/<loc>/g) || []).length, 14, "sitemap must list exactly 14 pages");
});

test("customer-facing jargon is gone from index, portal, payment and dashboard", () => {
  const index = (read("views/index.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-header.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-footer.ejs"), "utf8"));
  const portal = read("views/portal.ejs");
  const payment = read("public/payment.html");
  const dashboard = read("views/customer-dashboard.ejs");
  for (const text of JARGON) {
    assert.ok(!index.includes(text), "index.ejs still shows: " + text);
    assert.ok(!portal.includes(text), "portal.ejs still shows: " + text);
    assert.ok(!payment.includes(text), "payment.html still shows: " + text);
    assert.ok(!dashboard.includes(text), "customer-dashboard.ejs still shows: " + text);
  }
  assert.ok(index.includes("<strong>Home Fiber</strong>"));
  assert.ok(index.includes("Home Fiber Subscriber"));
  assert.ok(index.includes('placeholder="Username or phone number"'));
  assert.ok(index.includes('placeholder="Your password"'));
  assert.ok(index.includes("where your device is registered."));
  assert.ok(dashboard.includes("Home Fiber subscriber"));
  assert.ok(dashboard.includes("renew your broadband line"));
  assert.ok(dashboard.includes('href="/payment" data-key="pay_bill">Pay Bill</a>'), "footer Pay Bill link is tagged for translation");
  assert.ok(dashboard.includes('href="/payment"><span data-key="pay_bill">Pay Bill</span> →</a>'), "hero Pay Bill link keeps its arrow and is tagged for translation");
});

test("portal uses server-rendered helpline/WhatsApp and the plain Bengali device warning", () => {
  const portal = read("views/portal.ejs");
  const warning = "ডিভাইস শনাক্ত করা যায়নি। অনুগ্রহ করে FAZ NETWORK Wi-Fi লগইন পেজ থেকে চেষ্টা করুন।";
  // All five warnings share one plain sentence, rendered with the saved
  // brand name (JSON.stringify template in the source, FAZ NETWORK when the
  // brand is unset).
  const warningTemplate = '"ডিভাইস শনাক্ত করা যায়নি। অনুগ্রহ করে " + brandName + " Wi-Fi লগইন পেজ থেকে চেষ্টা করুন।"';
  assert.equal((portal.split(warningTemplate).length - 1), 5, "all five device warnings must use the plain sentence");
  assert.ok(portal.includes("হেল্পলাইন <%= supportPhone %>-এ যোগাযোগ করুন।"));
  assert.ok(portal.includes('<div class="foot"><% if(supportPhone){ %><%= supportPhone %>'), "portal foot must show the support phone only when set");
  assert.ok(portal.includes('typeof portalBaseUrl'), "portal foot must show the tenant host from portalBaseUrl");
  assert.ok(!portal.includes('faznetwork.com'), "portal must not hardcode the root host");
  assert.ok(portal.includes('<span id="payNum"><%= supportPhone %></span>'));
  assert.ok(portal.includes("<%= waNumber ? 'https://wa.me/' + waNumber : 'tel:' + supportPhone %>"));
  assert.ok(!portal.includes('id="helpline-whatsapp" href="#"'), "WhatsApp link must not be href=\"#\"");
  assert.ok(portal.includes('"<%= supportPhone %>"'), "JS helpline fallback must use the server-rendered value");
  assert.equal((portal.split("01339932887").length - 1), 0, "no root helpline literal may remain in the portal template");
  const html = render("portal", {});
  assert.ok(html.includes(warning), "rendered portal must show the plain warning");
  assert.ok(html.includes('href="https://wa.me/8801339932887"'), "rendered portal must link WhatsApp from brand settings");
  assert.ok(!html.includes('href="#"'), "rendered portal must not contain href=\"#\"");
});

test("payment page uses broadband wording and loads WhatsApp from public settings", () => {
  const payment = read("public/payment.html");
  assert.ok(payment.includes('<h2 data-key="broadband_bill_payment">Broadband Bill Payment</h2>'), "broadband heading is tagged for translation");
  assert.ok(payment.includes('<label for="subscriber-id" data-key="subscriber_username_id">Subscriber Username / ID</label>'), "subscriber label is tagged for translation");
  assert.ok(payment.includes('id="whatsapp-support-link"'));
  assert.ok(payment.includes('/api/settings/public'), "WhatsApp link must be set from /api/settings/public");
  assert.ok(payment.includes("loadSupportLink"));
  assert.ok(!payment.includes("PPPoE broadband bill"));
});


const REAL_OFFICE_ADDRESS = "Maligaon, Sarkar Para, Atwari, Panchagarh";
const SUPPORT_HOURS = "09:00 AM \u2013 06:00 PM (7 Days a Week / Daily)";

test("public pages render the real office address and support hours, never 24/7", () => {
  for (const view of ["about", "coverage", "contact", "privacy", "terms", "refund", "index", "packages", "support", "network", "compliance"]) {
    const locals = view === "coverage"
      ? { areas: [{ name: "Dhanmondi", href: "/new-connection?area=Dhanmondi" }], areasJson: '["Dhanmondi"]' }
      : (view === "index" || view === "packages") ? { packages: [], error: null, success: null } : {};
    const html = render(view, locals);
    assert.ok(html.includes(REAL_OFFICE_ADDRESS), view + " must show the real office address");
    assert.ok(html.includes(SUPPORT_HOURS), view + " must show the real support hours");
    assert.ok(!html.includes("24/7"), view + " must not claim 24/7 support");
    assert.ok(!html.includes("FAZ NETWORK, Bangladesh"), view + " must not show the generic office fallback");
  }
});

test("support hours and office address render from brand settings, with no root fallback when unset", () => {
  const custom = { ...BRAND, office_address: "Custom Office, Test Town", support_hours: "08:00 AM \u2013 10:00 PM (Daily)" };
  const html = ejs.render(read("views/contact.ejs"), { brandSettings: custom }, { filename: path.join(root, "views", "contact.ejs") });
  assert.ok(html.includes("Custom Office, Test Town"), "office address must render from the setting");
  assert.ok(html.includes("08:00 AM \u2013 10:00 PM (Daily)"), "support hours must render from the setting");
  assert.ok(!html.includes(SUPPORT_HOURS), "a custom support-hours value must replace the default");
  const blank = { ...BRAND, office_address: "", support_hours: "" };
  const fallbackHtml = ejs.render(read("views/contact.ejs"), { brandSettings: blank }, { filename: path.join(root, "views", "contact.ejs") });
  assert.ok(!fallbackHtml.includes(REAL_OFFICE_ADDRESS), "an unset office address must not fall back to the root address");
  assert.ok(!fallbackHtml.includes(SUPPORT_HOURS), "unset support hours must not fall back to the root schedule");
});

test("support_hours is a saved brand setting with an admin form field", () => {
  assert.ok(read("services/appSettings.js").includes('support_hours:"09:00 AM'), "appSettings defaults must carry support_hours");
  assert.ok(read("services/appSettings.js").includes("support_hours:s.support_hours"), "getBrandSettings must expose support_hours");
  assert.ok(read("controllers/settingsController.js").includes("support_hours:{max:1000}"), "settings validation must accept support_hours");
  const admin = (read("views/admin.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.ok(admin.includes('id="setSupportHours"'), "admin brand form must have a Support Hours field");
  assert.ok(admin.includes("setSupportHours:s.support_hours"), "admin brand form must load support_hours");
  assert.ok(admin.includes("support_hours:document.getElementById('setSupportHours').value"), "admin brand form must save support_hours");
});

const HOME_PACKAGES = [
  { id: 40, plan_name: "Home 500", profile_name: "45 Mbps", rate_limit: "45 Mbps", price: 500, duration_months: 1 },
  { id: 41, plan_name: "Home 700", profile_name: "80 Mbps", rate_limit: "80 Mbps", price: 650, duration_months: 1 },
];

function pppoeSection(html) {
  const start = html.indexOf('id="pppoePanel"');
  const end = html.indexOf('id="hotspotPanel"');
  assert.ok(start !== -1 && end !== -1 && start < end, "pppoePanel and hotspotPanel must exist");
  return html.slice(start, end);
}

test("home fiber cards show per-package taglines and bullets", () => {
  const html = render("index", { packages: HOME_PACKAGES, error: null, success: null });
  const section = pppoeSection(html);
  assert.ok(section.includes("Smooth everyday fiber for families — HD/4K streaming, online classes &amp; social media."), "45 Mbps card must show its tagline");
  assert.ok(section.includes("45 Mbps Unlimited Fiber Speed"), "45 Mbps card must show its speed bullet");
  assert.ok(section.includes("Buffer-Free HD/4K Streaming, YouTube &amp; Video Calls"), "45 Mbps card must show its streaming bullet");
  assert.ok(section.includes("High-capacity fiber for heavy users, gaming, freelancing &amp; small offices."), "80 Mbps card must show its tagline");
  assert.ok(section.includes("80 Mbps High-Speed Unlimited Fiber"), "80 Mbps card must show its speed bullet");
  assert.ok(section.includes("Fast Large-File Downloads, Low-Lag Gaming &amp; Office Work"), "80 Mbps card must show its gaming bullet");
  assert.ok(section.includes("Installation Charge: ৳1,000 (Router &amp; ONU excluded)"), "both cards must show the installation charge");
  assert.ok(!html.includes("Dedicated home broadband for everyday streaming, work and play."), "the old generic tagline must be gone");
  assert.ok(!html.includes("Fiber connectivity where available"), "the old generic bullet must be gone");
  assert.ok(!html.includes("Streaming, study &amp; work ready"), "the old generic bullet must be gone");
  assert.equal(html.split("Local customer support").length - 1, 1, "the old generic bullet must be gone from the fiber cards (only the hotspot template keeps it)");
  assert.ok(!/billing|auto-renew|device/i.test(section), "no billing-cycle, auto-renew or device-count bullet may appear in the fiber cards");
  assert.ok(!html.toLowerCase().includes("auto-renew"), "no auto-renew text anywhere on the homepage");
});

test("home fiber cards use DB tagline/features when present", () => {
  const html = render("index", { packages: [
    { id: 40, plan_name: "Home 500", profile_name: "45 Mbps", rate_limit: "45 Mbps", price: 500, duration_months: 1, tagline: "Custom DB tagline for the 45 plan.", features: ["Custom DB feature one", "Custom DB feature two"] },
    { id: 41, plan_name: "Home 700", profile_name: "80 Mbps", rate_limit: "80 Mbps", price: 650, duration_months: 1, tagline: "", features: "String feature one, String feature two" },
  ], error: null, success: null });
  const section = pppoeSection(html);
  assert.ok(section.includes("Custom DB tagline for the 45 plan."), "a DB tagline must replace the default tagline");
  assert.ok(section.includes("Custom DB feature one"), "DB array features must render");
  assert.ok(section.includes("Custom DB feature two"), "DB array features must render");
  assert.ok(!section.includes("Smooth everyday fiber for families"), "the 45 default tagline must not render when a DB tagline exists");
  assert.ok(!section.includes("45 Mbps Unlimited Fiber Speed"), "DB features must replace the default bullets");
  assert.ok(section.includes("String feature one"), "comma-separated string features must render");
  assert.ok(section.includes("String feature two"), "comma-separated string features must render");
  assert.ok(section.includes("High-capacity fiber for heavy users"), "the 80 default tagline must stay when its DB tagline is empty");
  assert.ok(!section.includes("80 Mbps High-Speed Unlimited Fiber"), "DB features must replace the 80 default bullets");
  const server = read("server.js");
  assert.ok(server.includes("SELECT * FROM packages WHERE tenant_id=$1 AND price>0 ORDER BY price ASC"), "the home route must select all package columns so optional tagline/features reach the view");
});

test("home fiber cards fall back to speed-based specs for other speeds", () => {
  const html = render("index", { packages: [
    { id: 42, plan_name: "Home 100", profile_name: "100 Mbps", rate_limit: "100 Mbps", price: 900, duration_months: 1 },
    { id: 43, plan_name: "120 Mbps Fiber", profile_name: "120 Mbps", rate_limit: "", price: 1200, duration_months: 1 },
  ], error: null, success: null });
  const section = pppoeSection(html);
  assert.ok(section.includes("Reliable high-speed fiber for your home and work."), "an unknown speed must fall back to the generic tagline");
  assert.ok(section.includes("100 Mbps Unlimited Fiber Speed"), "the fallback bullet must use the package own speed");
  assert.ok(section.includes("120 Mbps Unlimited Fiber Speed"), "the speed must fall back to the number parsed from the plan name");
  assert.ok(section.includes("Buffer-Free Streaming, Video Calls &amp; Everyday Browsing"), "the fallback streaming bullet must render");
  assert.ok(section.includes("Installation Charge: ৳1,000 (Router &amp; ONU excluded)"), "the fallback must keep the standard installation charge");
});

const LIVE_PACKAGES = [
  { id: 40, plan_name: "45 Mbps", profile_name: "45 Mbps", rate_limit: null, price: 500, duration_months: 1 },
  { id: 41, plan_name: "80 Mbps", profile_name: "80 Mbps", rate_limit: null, price: 700, duration_months: 1 },
];

const BANNED_GREEN = ["#ecfdf5", "#065f46", "#047857", "#10b981", "#6ee7b7", "#67f5c0", "#d1fae5", "#a7f3d0", "#34d399"];

test("home fiber grid centers two plans and the speed comes from the package name", () => {
  const html = render("index", { packages: LIVE_PACKAGES, error: null, success: null });
  const section = pppoeSection(html);
  assert.ok(!html.includes("Speed confirmed on connection"), "the placeholder speed text must be gone");
  assert.ok(!html.includes("speed-display"), "the oversized speed box must be gone");
  assert.ok(section.includes('<h3 class="mt-5 text-3xl font-black text-slate-900">45 Mbps</h3>'), "45 Mbps must show once as the card heading");
  assert.ok(section.includes('<h3 class="mt-5 text-3xl font-black text-slate-900">80 Mbps</h3>'), "80 Mbps must show once as the card heading");
  assert.ok(section.includes("45 Mbps Unlimited Fiber Speed"), "the 45 Mbps tagline bullets must still render");
  assert.ok(section.includes("80 Mbps High-Speed Unlimited Fiber"), "the 80 Mbps tagline bullets must still render");
  assert.ok(section.includes("৳500"), "45 Mbps card must show its price");
  assert.ok(section.includes("৳700"), "80 Mbps card must show its price");
  assert.ok(html.includes("package-grid-2"), "2 plans must use the centered 2-column grid");
  assert.ok(html.includes("max-width: 820px"), "the 2-plan grid must be capped at 820px");
  assert.ok(html.includes("repeat(2, 1fr)"), "the 2-plan grid must use repeat(2, 1fr)");
  const three = render("index", { packages: [...LIVE_PACKAGES, { id: 42, plan_name: "100 Mbps", profile_name: "100 Mbps", rate_limit: null, price: 900, duration_months: 1 }], error: null, success: null });
  assert.ok(three.includes("package-grid-3"), "3 plans must use the 3-plan grid");
  assert.ok(three.includes("repeat(auto-fit, minmax(290px, 1fr))"), "3+ plans must use the auto-fit grid");
  const one = render("index", { packages: [LIVE_PACKAGES[0]], error: null, success: null });
  assert.ok(one.includes("package-grid-1"), "1 plan must use the single centered card");
  assert.ok(!one.includes("Speed confirmed on connection"), "a single plan must not show the placeholder either");
});

test("package cards show each speed once with a tier label", () => {
  const html = render("index", { packages: LIVE_PACKAGES, error: null, success: null });
  const section = pppoeSection(html);
  const cards = section.split('<article class="package-card').slice(1).map((part) => '<article class="package-card' + part.split("</article>")[0] + "</article>");
  assert.equal(cards.length, 2, "two live PPPoE package cards must render");
  for (const card of cards) {
    assert.ok(!card.includes("compact-speed-value"), "a package card must not render the duplicate speed line");
  }
  assert.ok(cards[0].includes("PLAN / 01 • Home Fiber"), "the first card topline must read PLAN / 01 • Home Fiber");
  assert.ok(cards[1].includes("PLAN / 02 • Power Fiber"), "the second card topline must read PLAN / 02 • Power Fiber");
  assert.ok(cards[0].includes('<h3 class="mt-5 text-3xl font-black text-slate-900">45 Mbps</h3>'), "the first card heading must contain 45 Mbps");
  assert.ok(cards[1].includes('<h3 class="mt-5 text-3xl font-black text-slate-900">80 Mbps</h3>'), "the second card heading must contain 80 Mbps");
});

test("public pages use the corporate blue-and-silver palette with no green", () => {
  const views = [
    { view: "index", locals: { packages: LIVE_PACKAGES, error: null, success: null } },
    { view: "about", locals: {} },
    { view: "coverage", locals: { areas: [{ name: "Dhanmondi", href: "/new-connection?area=Dhanmondi" }], areasJson: '["Dhanmondi"]' } },
    { view: "contact", locals: {} },
    { view: "new-connection", locals: { packages: LIVE_PACKAGES, selectedPackage: "", selectedArea: "", helpline: "01339932887", error: null, success: null } },
    { view: "privacy", locals: {} },
    { view: "terms", locals: {} },
    { view: "refund", locals: {} },
    { view: "packages", locals: { packages: LIVE_PACKAGES, error: null, success: null } },
    { view: "support", locals: {} },
    { view: "network", locals: {} },
    { view: "compliance", locals: {} },
  ];
  for (const { view, locals } of views) {
    const html = render(view, locals);
    for (const token of ["#ffffff", "#f3f5f8", "#1d4ed8", "#0b1120"]) {
      assert.ok(html.includes(token), view + " must contain the corporate palette token " + token);
    }
    for (const token of BANNED_GREEN) {
      assert.ok(!html.toLowerCase().includes(token), view + " must not contain the green token " + token);
    }
    for (const word of ["emerald", "cyan", "violet", "mint"]) {
      assert.ok(!html.toLowerCase().includes(word), view + " must not contain the word " + word);
    }
    assert.ok(!html.includes("#070b14"), view + " must not reintroduce the dark background");
  }
});

test("footer Quick Links are readable on the navy footer", () => {
  const views = [
    { view: "index", locals: { packages: LIVE_PACKAGES, error: null, success: null } },
    { view: "about", locals: {} },
    { view: "coverage", locals: { areas: [{ name: "Dhanmondi", href: "/new-connection?area=Dhanmondi" }], areasJson: '["Dhanmondi"]' } },
    { view: "contact", locals: {} },
    { view: "new-connection", locals: { packages: LIVE_PACKAGES, selectedPackage: "", selectedArea: "", helpline: "01339932887", error: null, success: null } },
    { view: "privacy", locals: {} },
    { view: "terms", locals: {} },
    { view: "refund", locals: {} },
    { view: "packages", locals: { packages: LIVE_PACKAGES, error: null, success: null } },
    { view: "support", locals: {} },
    { view: "network", locals: {} },
    { view: "compliance", locals: {} },
  ];
  for (const { view, locals } of views) {
    const html = render(view, locals);
    assert.ok(html.includes("footer a{color:#cbd5e1"), view + " footer links need an explicit light colour rule");
    assert.ok(!/(?:^|[{};])\s*\.text-slate-300\s*\{[^}]*(?:#334155|#475569)/.test(html), view + " must not redefine .text-slate-300 globally to a dark colour");
    if (view !== "new-connection") {
      assert.ok(html.includes("Quick Links"), view + " footer must contain the Quick Links list");
      for (const link of FOOTER_LINKS) {
        assert.ok(html.includes('href="' + link + '"'), view + " footer is missing " + link);
      }
    }
  }
  const indexHtml = render("index", { packages: LIVE_PACKAGES, error: null, success: null });
  assert.ok(!indexHtml.includes("p,li,label,small{color:#334155}"), "no global p/li rule may paint footer list items dark");
  assert.ok(!indexHtml.includes("footer p,footer .text-xs{color:#334155"), "the stale dark footer paragraph rule must be gone");
});

test("landing page shows lifestyle photos in the split hero and showcase", () => {
  for (const img of ["hero-fiber-lifestyle.jpg", "lifestyle-family.jpg", "lifestyle-power.jpg"]) {
    const p = path.join(__dirname, "..", "public", "img", img);
    assert.ok(fs.existsSync(p), "public/img/" + img + " must exist");
    assert.ok(fs.statSync(p).size > 10000, "public/img/" + img + " must not be empty");
  }
  const html = render("index", { packages: LIVE_PACKAGES, error: null, success: null });
  assert.ok(html.includes('src="/img/hero-fiber-lifestyle.jpg"'), "hero must show the lifestyle photo");
  assert.ok(html.includes('href="/new-connection"') && html.includes("Get Connected"), "hero must link Get Connected to /new-connection");
  assert.ok(html.includes('href="#packages"') && html.includes("View Packages"), "hero must link View Packages to #packages");
  assert.ok(html.includes('src="/img/lifestyle-family.jpg"') && html.includes("Home &amp; Family Connectivity"), "showcase must show the family card");
  assert.ok(html.includes('src="/img/lifestyle-power.jpg"') && html.includes("Power Users, Gaming &amp; Remote Work"), "showcase must show the power-user card");
  assert.ok(html.includes('loading="lazy"'), "showcase images must load lazily");
});


test("about page shows the Leadership CEO section", () => {
  const imgPath = path.join(__dirname, "..", "public", "img", "ceo-fozle-rabbi.jpg");
  assert.ok(fs.existsSync(imgPath), "public/img/ceo-fozle-rabbi.jpg must exist");
  assert.ok(fs.statSync(imgPath).size > 10000, "public/img/ceo-fozle-rabbi.jpg must not be empty");
  const noBtrc = { ...BRAND, btrc_license_number: "" };
  const html = render("about", { brandSettings: noBtrc });
  assert.ok(html.includes('aria-label="Leadership"'), "about page must contain the Leadership section");
  assert.ok(html.includes("A message from our Founder"), "Leadership section must show the Founder message heading");
  assert.ok(html.includes("MD Fozle Rabbi"), "Leadership section must name MD Fozle Rabbi");
  assert.ok(html.includes("Founder &amp; CEO, FAZ NETWORK"), "Leadership section must show the Founder & CEO title");
  assert.ok(html.includes('src="/img/ceo-fozle-rabbi.jpg"'), "Leadership section must show the CEO photo");
  assert.ok(html.includes('alt="MD Fozle Rabbi, Founder and CEO of FAZ NETWORK"'), "CEO photo alt must mention MD Fozle Rabbi");
  assert.ok(html.includes("object-cover") && html.includes("object-top"), "CEO photo must use object-cover object-top framing");
  assert.ok(html.includes("Maligaon, Sarkar Para, Atwari, Panchagarh"), "Leadership message must show the office address");
  assert.ok(html.includes("09:00 AM – 06:00 PM"), "Leadership message must show the support hours");
});

test("public nav links to a dedicated page for every menu item", () => {
  const views = ["index", "about", "coverage", "contact", "privacy", "terms", "refund", "new-connection"];
  for (const view of views) {
    const src = (read("views/" + view + ".ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-header.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-footer.ejs"), "utf8"));
    const navStart = src.indexOf('id="landingNav"');
    const navEnd = src.indexOf("</nav>", navStart);
    assert.ok(navStart !== -1 && navEnd !== -1, view + " must have the landingNav block");
    const nav = src.slice(navStart, navEnd);
    for (const link of ["/packages", "/coverage", "/network", "/support", "/compliance"]) {
      assert.ok(nav.includes('href="' + link + '"'), view + " nav must link " + link);
    }
    // The old nav also linked /self-care next to the Customer Login button;
    // both lead to the same dashboard, so the redundant nav link is gone.
    assert.ok(!nav.includes('href="/self-care"'), view + " nav must not repeat the redundant Self-Care link (Customer Login covers it)");
    assert.ok(src.includes('id="customerLoginBtn"'), view + " must keep the Customer Login button accessible");
    for (const anchor of ['href="/#packages"', 'href="/#coverage"', 'href="/#support"', 'href="#packages"', 'href="#coverage"', 'href="#support"']) {
      assert.ok(!nav.includes(anchor), view + " nav must not use the anchor " + anchor);
    }
  }
});

test("network page shows the infrastructure story", () => {
  const noBtrc = { ...BRAND, btrc_license_number: "" };
  const html = render("network", { brandSettings: noBtrc });
  assert.ok(html.includes("1:4"), "network page must show the 1:4 split");
  assert.ok(html.includes("1:8"), "network page must show the 1:8 split");
  assert.ok(html.includes("Starlink"), "network page must name Starlink");
  assert.ok(html.includes("Maligaon, Sarkar Para, Atwari, Panchagarh"), "network page must show the office address");
  assert.ok(html.includes("09:00 AM – 06:00 PM"), "network page must show the support hours");
  assert.ok(html.includes('href="/packages"'), "network page must link to packages");
  assert.ok(html.includes('href="/new-connection"'), "network page must link to new-connection");
  assert.ok(!/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(html), "network page must not expose an IP address");
  assert.ok(!html.toLowerCase().includes("router"), "network page must not expose router internals");
  for (const token of BANNED_GREEN) {
    assert.ok(!html.toLowerCase().includes(token), "network page must not contain the green token " + token);
  }
  assert.ok(!html.includes("linear-gradient"), "network page must not use a gradient");
});

test("packages page renders the real packages", () => {
  const noBtrc = { ...BRAND, btrc_license_number: "" };
  const html = render("packages", { brandSettings: noBtrc, packages: HOME_PACKAGES, error: null, success: null });
  const section = pppoeSection(html);
  assert.ok(section.includes("45 Mbps"), "packages page must show the 45 Mbps plan");
  assert.ok(section.includes("80 Mbps"), "packages page must show the 80 Mbps plan");
  assert.ok(section.includes("৳500"), "packages page must show the ৳500 price");
  assert.ok(section.includes("৳650"), "packages page must show the ৳650 price");
  assert.ok(section.includes("PLAN / 01 • Home Fiber"), "packages page must show the Home Fiber tier label");
  assert.ok(section.includes("PLAN / 02 • Power Fiber"), "packages page must show the Power Fiber tier label");
  assert.ok(html.includes('href="/new-connection"'), "packages page must link to new-connection");
  assert.ok(html.includes('href="/network"'), "packages page must link to the network page");
  assert.ok(html.includes('Internet <span class="gradient-text">packages.</span></h1>'), "packages page must keep its single Internet packages heading");
  assert.ok(!html.includes("PLANS BUILT FOR YOUR WORLD"), "packages page must not repeat the homepage section eyebrow");
  assert.ok(!html.includes('Choose your <span class="gradient-text">connection.</span>'), "packages page must not repeat the homepage Choose your connection heading");
  const homeHtml = render("index", { packages: HOME_PACKAGES, error: null, success: null });
  assert.ok(homeHtml.includes('Choose your <span class="gradient-text">connection.</span></h2>'), "homepage must keep its Choose your connection heading");
});

test("support page shows the help hub", () => {
  const noBtrc = { ...BRAND, btrc_license_number: "" };
  const html = render("support", { brandSettings: noBtrc });
  assert.ok(html.includes("01339932887"), "support page must show the helpline");
  assert.ok(html.includes("https://wa.me/8801339932887"), "support page must link WhatsApp from brand settings");
  assert.ok(html.includes("Maligaon, Sarkar Para, Atwari, Panchagarh"), "support page must show the office address");
  assert.ok(html.includes("09:00 AM – 06:00 PM"), "support page must show the support hours");
  assert.ok(html.includes('href="/self-care"'), "support page must link to Self-Care");
  assert.ok(html.includes('href="/new-connection"'), "support page must link to new-connection");
  assert.ok(html.includes('href="/packages"'), "support page must link to packages");
});

test("active menu item matches the current route", () => {
  const aboutSrc = (read("views/about.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-header.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-footer.ejs"), "utf8"));
  assert.ok(aboutSrc.includes("nav-active"), "about.ejs must carry the nav-active marking");
  const packagesActive = render("packages", { brandSettings: BRAND, packages: LIVE_PACKAGES, error: null, success: null, currentPath: "/packages" });
  assert.ok(packagesActive.includes('href="/packages" class="hover:text-blue-700 nav-active"'), "Packages must be active on /packages");
  assert.ok(!packagesActive.includes('href="/coverage" class="hover:text-blue-700 nav-active"'), "Coverage must not be active on /packages");
  const aboutPackages = render("about", { brandSettings: BRAND, currentPath: "/packages" });
  assert.ok(aboutPackages.includes('href="/packages" class="hover:text-blue-700 nav-active"'), "Packages must be active on the about page when the current path is /packages");
  const aboutNoPath = render("about", { brandSettings: BRAND });
  assert.ok(!aboutNoPath.includes(' nav-active"'), "no menu item is active when currentPath is not passed");
  const complianceActive = render("compliance", { brandSettings: BRAND, currentPath: "/compliance" });
  assert.ok(complianceActive.includes('href="/compliance" class="hover:text-blue-700 nav-active"'), "Compliance must be active on /compliance");
  assert.ok(!complianceActive.includes('href="/packages" class="hover:text-blue-700 nav-active"'), "Packages must not be active on /compliance");
});

test("renderPackages loads packages with the same query as the home route", async () => {
  const db = require("../db");
  const controller = require("../controllers/publicPagesController");
  const originalQuery = db.query;
  const ROWS = [
    { id: 40, plan_name: "45 Mbps", profile_name: "45 Mbps", rate_limit: null, price: 500, duration_months: 1 },
    { id: 41, plan_name: "80 Mbps", profile_name: "80 Mbps", rate_limit: null, price: 700, duration_months: 1 },
    { id: 42, plan_name: "Expired Plan", profile_name: "Expired Plan", rate_limit: null, price: 100, duration_months: 1 },
  ];
  let seenSql = "";
  db.query = async (sql) => { seenSql = String(sql); return { rows: ROWS }; };
  let captured = null;
  const res = { render(view, locals) { captured = { view, locals }; } };
  try {
    await controller.renderPackages({ path: "/packages" }, res);
  } finally {
    db.query = originalQuery;
  }
  assert.ok(seenSql.includes("SELECT * FROM packages WHERE tenant_id=$1 AND price>0 ORDER BY price ASC"), "renderPackages must use the home route's package query");
  assert.equal(captured.view, "packages");
  assert.deepEqual(captured.locals.packages.map((p) => p.id), [40, 41], "renderPackages must filter excluded plans like the home route");
  assert.equal(captured.locals.error, null);
  assert.equal(captured.locals.success, null);
  assert.equal(captured.locals.currentPath, "/packages");
});

test("compliance page shows the policy", () => {
  const noBtrc = { ...BRAND, btrc_license_number: "" };
  const html = render("compliance", { brandSettings: noBtrc });
  assert.ok(html.includes("Bangladesh Telecommunication Regulation Act, 2001"), "compliance page must cite the Regulation Act");
  assert.ok(html.includes("BTRC"), "compliance page must name BTRC");
  assert.ok(html.includes("Cyber Security Ordinance, 2025"), "compliance page must cite the Cyber Security Ordinance");
  assert.ok(html.includes("Unauthorized reselling"), "compliance page must ban unauthorized reselling");
  assert.ok(html.includes("illegal VoIP"), "compliance page must ban illegal VoIP");
  assert.ok(html.includes("DDoS"), "compliance page must ban DDoS attacks");
  assert.ok(html.includes("child exploitation material"), "compliance page must ban child exploitation material");
  assert.ok(html.includes("immediately suspend or permanently terminate"), "compliance page must state the suspension right");
  assert.ok(html.includes("legally obligated to cooperate"), "compliance page must state the cooperation duty");
  assert.ok(html.includes("Maligaon, Sarkar Para, Atwari, Panchagarh"), "compliance page must show the office address");
  assert.ok(html.includes("09:00 AM – 06:00 PM"), "compliance page must show the support hours");
  assert.ok(html.includes('href="/contact"'), "compliance page must link to contact");
  assert.ok(!/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(html), "compliance page must not expose an IP address");
  assert.ok(!html.toLowerCase().includes("router"), "compliance page must not expose router internals");
  for (const token of BANNED_GREEN) {
    assert.ok(!html.toLowerCase().includes(token), "compliance page must not contain the green token " + token);
  }
});

test("Self-Care dashboard uses the corporate blue theme with a crisp logo and Verified badge", () => {
  const noBtrc = { ...BRAND, btrc_license_number: "" };
  const html = render("customer-dashboard", { brandSettings: noBtrc });
  assert.ok(html.includes('<img src="/api/brand-media/logo" alt="" class="h-10 w-auto max-w-[130px] object-contain">'), "dashboard header must render the brand logo plainly with object-contain");
  assert.ok(!html.includes("from-emerald-600 to-teal-800"), "dashboard header must not wrap the logo in a green gradient box");
  assert.ok(html.includes("bg-white backdrop-blur-xl"), "dashboard header must be solid white");
  assert.ok(!html.includes("bg-white/75"), "dashboard header must not use the translucent white");
  assert.ok(html.includes("bg-blue-600 px-2.5 py-1 text-[11px] font-extrabold text-white border border-white/25"), "Verified badge must be a solid royal-blue pill with white text");
  assert.ok(html.includes('icon("check","h-3.5 w-3.5")'), "Verified badge must keep the check icon");
  assert.ok(!html.includes("bg-emerald-300/20"), "the old translucent green Verified badge must be gone");
  assert.ok(html.includes("border-blue-100 bg-blue-50"), "Secure customer portal pill must be blue");
  assert.ok(!html.includes("border-emerald-100"), "no emerald pill borders may remain");
  assert.ok(html.includes("background:#f8fafc"), "dashboard background must be flat #f8fafc");
  assert.ok(!html.includes("rgba(16,185,129"), "no mint-green radial wash may remain");
  for (const token of ["text-emerald-700", "text-emerald-600", "text-emerald-200", "bg-emerald-700", "bg-teal-50", "text-teal-700", "text-teal-800", "text-emerald-900", "border-emerald-200"]) {
    assert.ok(!html.includes(token), "dashboard must not contain " + token);
  }
  assert.ok(!/bg-emerald-50(?!0)/.test(html), "dashboard must not contain bg-emerald-50 except the online pill dot");
  assert.ok(html.includes("bg-emerald-300"), "the Online status pulse dot must stay emerald");
  assert.ok(html.includes('kind==="online"?"bg-emerald-100 text-emerald-800"'), "the online pill kind must stay emerald");
  assert.ok(html.includes("bg-emerald-300/15"), "the FAZ connected chip must stay emerald");
  assert.ok(html.includes("bg-rose-300/15"), "the Renewal due chip must be rose");
});

test("Self-Care dashboard inline scripts parse without syntax errors", () => {
  const Script = require("node:vm").Script;
  const noBtrc = { ...BRAND, btrc_license_number: "" };
  const html = render("customer-dashboard", { brandSettings: noBtrc });
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 2, "dashboard must have at least two inline script blocks (safety net + main)");
  for (const code of blocks) {
    assert.doesNotThrow(() => new Script(code), "dashboard inline script must parse without syntax errors");
  }
});
test("each standalone public page renders exactly one h1", () => {
  for (const view of ["packages", "coverage", "network", "support", "about", "compliance"]) {
    const locals = view === "coverage"
      ? { areas: [{ name: "Dhanmondi", href: "/new-connection?area=Dhanmondi" }], areasJson: '["Dhanmondi"]' }
      : view === "packages" ? { packages: [], error: null, success: null } : {};
    const html = render(view, locals);
    const h1s = html.match(/<h1[\s>]/g) || [];
    assert.equal(h1s.length, 1, view + " must render exactly one h1, found " + h1s.length);
  }
});

test("public header logo uses the 767px mobile breakpoint in every public template", () => {
  for (const view of ["index", "about", "coverage", "contact", "privacy", "terms", "refund", "new-connection", "packages", "support", "network", "compliance"]) {
    const src = (read("views/" + view + ".ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-header.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-footer.ejs"), "utf8"));
    assert.ok(src.includes("@media(max-width:767px)"), view + " must use the 767px mobile logo breakpoint");
    assert.ok(!src.includes("@media(max-width:640px){.brand-logo-img"), view + " must not keep the 640px logo breakpoint");
  }
});

test("Owner ISP homepage never exposes SaaS Pricing navbar, banner or footer links", () => {
  const rootHtml = render("index", { packages: [], error: null, success: null, isRootTenant: true, tenantId: 1, hostMode: "isp_site" });
  assert.ok(!rootHtml.includes('/saas-pricing'), "Owner ISP navbar/footer must not link /saas-pricing");
  assert.ok(!rootHtml.includes('id="saasHighlight"'), "Owner ISP homepage must not show the SaaS highlight banner");

  const tenantHtml = render("index", { packages: [], error: null, success: null, isRootTenant: false, tenantId: 2, hostMode: "isp_site" });
  assert.ok(!tenantHtml.includes("/saas-pricing"), "tenant homepage must never expose /saas-pricing");
  assert.ok(!tenantHtml.includes('id="saasHighlight"'), "tenant homepage must not show the SaaS banner");
});

test("Public ISP subpages never expose /saas-pricing links", () => {
  for (const view of ["about", "packages", "support", "coverage"]) {
    const locals = view === "coverage" ? { areas: [], areasJson: "[]" } : {};
    const rootHtml = render(view, { ...locals, isRootTenant: true, tenantId: 1, hostMode: "isp_site" });
    assert.ok(!rootHtml.includes('href="/saas-pricing"'), view + " root render must not link SaaS Pricing");
    const tenantHtml = render(view, { ...locals, isRootTenant: false, tenantId: 2, hostMode: "isp_site" });
    assert.ok(!tenantHtml.includes("/saas-pricing"), view + " tenant render must hide /saas-pricing");
  }
});

test("SaaS landing page (saas-pricing) renders single Login CTA and clean SaaS nav without local ISP links", () => {
  const html = render("saas-pricing", {
    plans: [{ id: 1, name: "Starter", monthly_price: 500, validity_days: 30, min_customers: 20, max_customers: 120, max_routers: 5, is_trial: false, is_custom: false, features_json: [] }],
    baseDomain: "faznetwork.com", isRootTenant: true, tenantId: 1, hostMode: "saas_app", currentPath: "/",
    brandSettings: { company_name: "FAZ NETWORK", whatsapp_number: "01711000000" }
  });
  assert.ok(html.includes('id="landingNav"'), "shared navbar must render");
  assert.ok(html.includes('href="/login"'), "SaaS landing must link unified Login");
  assert.ok(!html.includes('href="/reseller/login"'), "SaaS landing must use single unified Login CTA");
  assert.ok(html.includes('id="saasPlansGrid"'), "SaaS landing must render plans grid");
  assert.ok(html.includes("Request Live Demo"), "SaaS hero must render Request Live Demo CTA");
  assert.ok(html.includes("https://wa.me/8801711000000?text="), "Request Live Demo must link to configured WhatsApp");
  assert.ok(!/free trial|14-day/i.test(html), "SaaS landing must not contain Free Trial or 14-day copy");
  const headerHtml = html.slice(0, html.indexOf("</header>"));
  assert.ok(!headerHtml.includes('href="/packages"'), "SaaS landing navbar must not include local Home Fiber /packages");
  assert.ok(!headerHtml.includes('href="/coverage"'), "SaaS landing navbar must not include local /coverage");
  assert.ok(!headerHtml.includes('id="saasLangSelect"'), "SaaS landing header must not render language switcher");
  assert.ok(headerHtml.includes("saas-header"), "SaaS header must apply mobile Login + hamburger alignment");
  assert.ok(html.includes('id="mobileNavToggle"'), "mobile hamburger must render");
  assert.ok(html.includes('class="saas-marquee-track"'), "SaaS hero must render smooth CSS icon-sticker marquee");
  for (const label of [
    "PPPoE &amp; Hotspot Automation",
    "OLT / ONT &amp; Fiber Monitor",
    "bKash / SSLCommerz / aamarPay",
    "Reseller Portal &amp; Ledger",
    "WhatsApp &amp; SMS Alerts",
    "Customer Self-Care",
    "Multi-Tenant Cloud Isolation"
  ]) {
    assert.ok(html.includes(label), "SaaS hero marquee must include: " + label);
  }
  const footerHtml = html.slice(html.indexOf("<footer"));
  assert.ok(footerHtml.includes('id="saasLangSelect"'), "English/বাংলা toggle must render in SaaS footer corner");
  assert.ok(footerHtml.includes("Platform") && footerHtml.includes("Legal"), "minimal 3-column SaaS footer must render");
  assert.ok(footerHtml.includes('href="/#plans"'), "SaaS footer must link Plans");
  assert.ok(footerHtml.includes('href="/login"'), "SaaS footer must link Login");
  assert.ok(footerHtml.includes('href="/privacy"') && footerHtml.includes('href="/terms"') && footerHtml.includes('href="/refund"'), "SaaS footer must include legal links");
  assert.ok(!footerHtml.includes('href="/about"') && !footerHtml.includes('href="/coverage"') && !footerHtml.includes('href="/compliance"'), "SaaS footer must not include local ISP links");
  assert.ok(html.includes(".brand-has-logo .brand-name-text{display:none}"), "logo must hide the brand-name text like every other public page");
  assert.ok(html.includes(".brand-logo-img{height:100px;width:auto;max-width:130px;object-fit:contain}"), "logo size must match the shared public header");
});

test("Owner ISP homepage keeps full Quick Links footer while saas_app legal pages use SaaS copy", () => {
  const ispHtml = render("index", { packages: [], error: null, success: null, isRootTenant: true, tenantId: 1, hostMode: "isp_site" });
  const ispFooter = ispHtml.slice(ispHtml.indexOf("<footer"));
  assert.ok(ispFooter.includes('href="/about"') && ispFooter.includes('href="/coverage"'), "Owner ISP footer must keep local ISP links");

  const saasPrivacy = render("privacy", { isRootTenant: true, tenantId: 1, hostMode: "saas_app" });
  assert.ok(saasPrivacy.includes("request account and data deletion"), "SaaS privacy policy must include account/data deletion contact guidance");
  assert.ok(!saasPrivacy.includes("NID photos"), "SaaS privacy policy must not show local fiber NID copy");

  const saasTerms = render("terms", { isRootTenant: true, tenantId: 1, hostMode: "saas_app" });
  assert.ok(saasTerms.includes("paid monthly or annual subscription plans"), "SaaS terms must describe paid SaaS subscription billing");
  assert.ok(!/14-day|free trial/i.test(saasTerms), "SaaS terms must not mention free trials");
  assert.ok(!saasTerms.includes("home fiber internet"), "SaaS terms must not show local home fiber copy");

  const saasRefund = render("refund", { isRootTenant: true, tenantId: 1, hostMode: "saas_app" });
  assert.ok(saasRefund.includes("before your next billing cycle"), "SaaS refund policy must describe SaaS subscription cancellation");
  assert.ok(!/14-day|free trial/i.test(saasRefund), "SaaS refund policy must not mention free trials");
  assert.ok(!saasRefund.includes("Send Money"), "SaaS refund policy must not show manual Send Money ISP copy");

  const ispRefund = render("refund", { isRootTenant: true, tenantId: 1, hostMode: "isp_site" });
  assert.ok(ispRefund.includes("Send Money"), "Owner ISP refund policy must remain unchanged");
});

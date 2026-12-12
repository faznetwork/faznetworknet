"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const adminEjs = (read("views/admin.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
const customerProfileEjs = read("views/customer-profile.ejs");
const customerDashboardEjs = read("views/customer-dashboard.ejs");
const resellerProfileEjs = read("views/reseller-customer-profile.ejs");
const resellerCustomersEjs = read("views/reseller-customers.ejs");
const resellerCustomersJs = read("public/js/reseller-customers.js");
const customerController = read("controllers/customerController.js");
const resellerPortalController = read("controllers/resellerPortalController.js");

// The Quick-View popup is built by viewCustomerDetails in admin.ejs; slice it
// out so the assertions below check the popup itself, not another surface
// that happens to share a class name.
const quickViewStart = adminEjs.indexOf("async function viewCustomerDetails");
const quickViewEnd = adminEjs.indexOf("async function fetchCustomers", quickViewStart);
const quickView = quickViewStart >= 0 && quickViewEnd > quickViewStart
  ? adminEjs.slice(quickViewStart, quickViewEnd)
  : "";

test("Quick-View popup is found for the assertions below", () => {
  assert.ok(quickViewStart >= 0, "viewCustomerDetails must exist in admin.ejs");
  assert.ok(quickViewEnd > quickViewStart, "fetchCustomers must follow viewCustomerDetails");
  assert.ok(quickView.length > 1000, "Quick-View slice must contain the popup code");
});

test("Quick-View header uses the unified light theme, not dark charcoal or dark green", () => {
  assert.ok(
    adminEjs.includes(".customer-quick-modal .modal-header{padding:20px 22px;background:#ffffff;color:#0f172a;border-bottom:1px solid #e5e7eb}"),
    "Quick-View header must use the crisp white light theme"
  );
  assert.ok(
    !adminEjs.includes(".customer-quick-modal .modal-header{padding:20px 22px;background:linear-gradient(120deg,#0a3d2e,#116149);color:#fff;border:0}"),
    "the old dark-green Quick-View header must be gone"
  );
});

test("Quick-View avatar shows the uploaded photo with initials fallback", () => {
  assert.ok(quickView.includes("const quickPhotoUrl = String(user.photo_url"), "Quick-View must read photo_url");
  assert.ok(quickView.includes("quickAvatarImg"), "Quick-View must build a photo img for the avatar");
  assert.ok(quickView.includes("onerror="), "a failed photo must hide itself via onerror");
   assert.ok(quickView.includes("this.style.display="), "a failed photo must hide itself");
    assert.ok(quickView.includes("this.nextElementSibling"), "a failed photo must reveal the initials fallback");
  assert.ok(quickView.includes("${quickAvatarImg}<span${quickPhotoUrl"), "the avatar must render the photo img plus the initials span");
  assert.ok(!quickView.includes('<div class="quick-avatar">${escapeHtml(initials)}</div>'), "the initials-only avatar must be gone");
});

test("Quick-View shows the Verified / Unverified badge from phone_verified_at", () => {
  assert.ok(quickView.includes("badge-verified"), "Quick-View must render the Verified badge");
  assert.ok(quickView.includes("customer-unverified-badge"), "Quick-View must render the Unverified badge");
  assert.ok(quickView.includes('id="quickViewBadge"'), "the badge must live in a #quickViewBadge slot");
  assert.ok(quickView.includes("Boolean(customer.phone_verified_at)"), "the badge must refresh from the profile() response");
});

test("Quick-View shows the complete customer fields", () => {
  for (const id of ["quickViewBillingStatus", "quickViewAreaZone", "quickViewAddress", "quickViewEmail", "quickViewKyc", "quickViewMapLink"]) {
    assert.ok(quickView.includes(id), "Quick-View must render " + id);
  }
  assert.ok(quickView.includes("Open in Google Maps"), "Quick-View must link the address to Google Maps");
  assert.ok(quickView.includes("Billing Status"), "Quick-View must label the Billing Status field");
  assert.ok(quickView.includes("Area / Zone"), "Quick-View must label the Area / Zone field");
  assert.ok(quickView.includes("KYC / NID"), "Quick-View must label the KYC / NID field");
});

test("profile() returns Area/Zone and the fiber fields the 360 modal and Quick-View need", () => {
  assert.ok(customerController.includes("area_zone:clean(dbUser?.area_zone,150)"), "profile() must return area_zone");
  assert.ok(customerController.includes("olt_pon_port:clean(dbUser?.olt_pon_port,100)"), "profile() must return olt_pon_port");
  assert.ok(customerController.includes("onu_mac:clean(dbUser?.onu_mac,100)"), "profile() must return onu_mac");
  assert.ok(customerController.includes("router_mac:clean(dbUser?.router_mac,100)"), "profile() must return router_mac");
});

test("reseller portal queries return photo and verified status", () => {
  const photoCount = (resellerPortalController.match(/c\.photo_url/g) || []).length;
  const verifiedCount = (resellerPortalController.match(/c\.phone_verified_at/g) || []).length;
  assert.ok(photoCount >= 2, "both reseller queries (list + get) must select c.photo_url, found " + photoCount);
  assert.ok(verifiedCount >= 2, "both reseller queries (list + get) must select c.phone_verified_at, found " + verifiedCount);
  assert.ok(resellerPortalController.includes("c.area_zone,"), "reseller getCustomer must select the customer area_zone");
});

test("360 modal and 360 page show the Unverified badge", () => {
  assert.ok(adminEjs.includes("cpCustomerUnverifiedBadge"), "360 modal must have the Unverified badge");
  assert.ok(customerProfileEjs.includes("customerUnverifiedBadge"), "360 page hero must have the Unverified badge");
  assert.ok(customerProfileEjs.includes("phone2UnverifiedBadge"), "360 page phone row must have the Unverified badge");
});

test("360 modal has an editable Area/Zone field", () => {
  assert.ok(adminEjs.includes('id="cpAreaZone"'), "360 modal must have the Area/Zone input");
  assert.ok(adminEjs.includes("setVal('cpAreaZone',customer.area_zone||'')"), "360 modal must fill Area/Zone from profile()");
  assert.ok(adminEjs.includes("areaZone:m.querySelector('#cpAreaZone').value.trim()"), "360 modal save must send Area/Zone");
});

test("Self-Care and reseller profile heroes use the unified light theme", () => {
  assert.ok(customerDashboardEjs.includes(".hero{position:relative;overflow:hidden;background:#ffffff;border:1px solid #e2e8f0;color:#0f172a"), "Self-Care hero must use unified light theme");
  assert.ok(resellerProfileEjs.includes(".hero{background:#ffffff;color:#0f172a;border:1px solid #e2e8f0"), "reseller profile hero must use unified light theme");
});

test("Add/Edit form shows Unverified badges for phone and email", () => {
  assert.ok(adminEjs.includes("phoneUnverifiedBadge"), "Add/Edit form must have the phone Unverified badge");
  assert.ok(adminEjs.includes("emailUnverifiedBadge"), "Add/Edit form must have the email Unverified badge");
  assert.ok(adminEjs.includes("unverifiedBadge: 'phoneUnverifiedBadge'"), "phone verification controller must wire the Unverified badge");
  assert.ok(adminEjs.includes("unverifiedBadge: 'emailUnverifiedBadge'"), "email verification controller must wire the Unverified badge");
});

test("reseller directory and profile show photo avatar and Verified/Unverified badge", () => {
  assert.ok(resellerCustomersJs.includes("function resellerAvatar"), "reseller directory must have the avatar helper");
  assert.ok(resellerCustomersJs.includes("resellerAvatar(c)"), "reseller directory rows must render the avatar");
  assert.ok(resellerCustomersJs.includes("resellerVerifiedBadge(c)"), "reseller directory rows must render the badge");
  assert.ok(resellerProfileEjs.includes("resellerCustomerPhoto"), "reseller profile must have the photo element");
  assert.ok(resellerProfileEjs.includes("resellerCustomerBadge"), "reseller profile must have the badge slot");
  assert.ok(resellerCustomersEjs.includes("resellerPhoneUnverifiedBadge"), "reseller add form must have the Unverified badge");
});

test("Verified badges use the shared corporate blue .badge-verified class", () => {
  assert.ok(adminEjs.includes(".badge.badge-verified"), "admin.ejs must define the shared .badge-verified class");
  for (const id of ["phoneVerifiedBadge", "emailVerifiedBadge", "cpPhoneVerifiedBadge", "cpEmailVerifiedBadge", "cpvPhoneDone", "cpvEmailDone"]) {
    assert.ok(adminEjs.includes('id="' + id + '" class="badge badge-verified d-none"'), "admin.ejs " + id + " must use .badge-verified");
  }
  assert.ok(adminEjs.includes('id="cpCustomerVerifiedBadge" class="badge badge-verified rounded-pill px-3 py-2 d-none"'), "360 modal header badge must use .badge-verified");
  assert.ok(!adminEjs.includes("customer-verified-badge"), "the old list-row badge class must be gone");
  assert.ok(!adminEjs.includes("customer-verified-label"), "the old list-row badge label class must be gone");
  assert.ok(adminEjs.includes('class="badge badge-verified" title="Verified"'), "list-row/quick-view badge must use .badge-verified");
  assert.ok(customerProfileEjs.includes(".badge.badge-verified"), "customer-profile.ejs must define .badge-verified");
  assert.ok(customerProfileEjs.includes('class="badge badge-verified d-none">Verified</span>'), "360 page badges must use .badge-verified");
  assert.ok(!customerProfileEjs.includes('text-bg-success d-none">Verified'), "360 page must not keep a green Verified badge");
  assert.ok(resellerCustomersEjs.includes(".badge.badge-verified"), "reseller-customers.ejs must define .badge-verified");
  assert.ok(resellerCustomersEjs.includes('id="resellerPhoneVerifiedBadge" class="badge badge-verified d-none"'), "reseller add form badge must use .badge-verified");
  assert.ok(resellerProfileEjs.includes(".badge.badge-verified"), "reseller-customer-profile.ejs must define .badge-verified");
  assert.ok(resellerProfileEjs.includes("'<span class=\"badge badge-verified\">Verified</span>'"), "reseller profile badge must use .badge-verified");
  assert.ok(resellerCustomersJs.includes("badge badge-verified"), "reseller directory rows must use .badge-verified");
  assert.ok(adminEjs.includes("customer-unverified-badge"), "Unverified row badge must stay");
  assert.ok(adminEjs.includes("text-bg-warning"), "Unverified badges must stay amber");
});

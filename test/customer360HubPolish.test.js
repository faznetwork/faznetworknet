"use strict";
// Customer 360 Hub polish (built 2026-12-04):
// - Balanced 3-column layout: Personal & Compliance, Network & Fiber
//   Credentials and Billing & Payment History sit side-by-side on desktop
//   (equal heights, zero empty space), stacked on mobile.
// - Merged Phone / WhatsApp row: one row labelled "Phone / WhatsApp" with the
//   primary phone; a secondary WhatsApp note shows ONLY when a different
//   WhatsApp number is stored (digit-normalized comparison). The old page
//   rendered WhatsApp as its own row falling back to the primary phone, so
//   the same number appeared twice.
// - Universal Network Mapping hidden from the 360 page UI only: the section,
//   its loader, listener and 60s interval are gone from the frontend. The
//   backend discovery jobs, routes and tables are untouched.
// - Billing & Payment History retention: no scheduled/retention job may ever
//   delete transactions or audit rows (whole-customer deletion in
//   removeCustomer is deliberate and out of scope for this guard).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
const controller = fs.readFileSync(path.join(__dirname, "..", "controllers", "customerController.js"), "utf8");

test("360 layout: Personal & Compliance, Network & Fiber Credentials and Billing share a balanced 3-column desktop grid", () => {
  assert.match(profile, /Personal &amp; Compliance/);
  assert.match(profile, /Network &amp; Fiber Credentials/);
  assert.match(profile, /@media\(min-width:768px\)\{\.customer-info-accordions\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\);align-items:stretch\}/);
  // Mobile still stacks the three panels.
  // Billing & Payment History is the third grid item (compact list panel).
  const gridStart = profile.indexOf('<div class="customer-info-accordions">');
  const shellClose = profile.indexOf("</div></div></section>", gridStart);
  const segment = profile.slice(gridStart, shellClose);
  assert.ok(segment.indexOf("Personal &amp; Compliance") >= 0 && segment.indexOf("Network &amp; Fiber Credentials") > segment.indexOf("Personal &amp; Compliance") && segment.indexOf("Billing &amp; Payment History") > segment.indexOf("Network &amp; Fiber Credentials"), "all three panels sit inside the 3-column grid, in order");
  assert.match(profile, /id="billingCompactList"/, "billing renders as a compact list");
  assert.doesNotMatch(profile, /<tbody id="ledger">/, "full billing table is gone");
  assert.match(profile, /@media\(max-width:767\.98px\)\{\.customer-info-accordions\{display:flex;flex-direction:column/);
  // Both accordions stay functional details/summary blocks.
  assert.equal((profile.match(/<details class="customer-info-accordion/g) || []).length, 2);
});

test("360 Personal & Compliance shows one merged Phone / WhatsApp row, not two duplicate rows", () => {
  assert.equal((profile.match(/Phone \/ WhatsApp/g) || []).length, 1, "exactly one merged row label");
  assert.doesNotMatch(profile, /<div class="label">WhatsApp<\/div>/, "no separate WhatsApp row");
  assert.doesNotMatch(profile, /contactWhatsapp/, "no WhatsApp fallback element");
  assert.doesNotMatch(profile, /c\.whatsapp_phone\|\|c\.phone/, "WhatsApp must not fall back to the primary phone");
  assert.match(profile, /id="phone2VerifiedBadge"/, "verified badge lives on the merged row");
  assert.match(profile, /id="whatsappSecondary"/, "secondary WhatsApp note container exists");
  assert.match(profile, /id="whatsappSecondaryNumber"/, "secondary WhatsApp number element exists");
  // The secondary note shows only when WhatsApp differs, compared digit-normalized (0-form vs 880-form).
  assert.match(profile, /waNorm\(c\.whatsapp_phone\)!==waNorm\(c\.phone\)/);
  assert.match(profile, /waNorm=v=>\{const d=waDigits\(v\);return d\.length===13&&d\.startsWith\('880'\)\?'0'\+d\.slice\(3\):d;\}/);
});

test("Universal Network Mapping is gone from the 360 page UI", () => {
  assert.doesNotMatch(profile, /Universal Network Mapping/);
  assert.doesNotMatch(profile, /loadNetworkMap/);
  assert.doesNotMatch(profile, /networkMap/);
  assert.doesNotMatch(profile, /\/api\/network-map/);
  assert.doesNotMatch(profile, /network-map-table-scroll/);
  // The shared router-identity render still works (it sets routerMac/liveIp/pool).
  assert.match(profile, /function renderRouterIdentity\(\)/);
  assert.match(profile, /\$\('routerMac'\)\.textContent/);
  assert.match(profile, /\$\('liveIp'\)\.textContent/);
});

test("network-mapping backend is intact (frontend-only removal)", () => {
  assert.ok(fs.existsSync(path.join(__dirname, "..", "jobs", "networkDiscovery.js")), "discovery job still present");
  const discovery = fs.readFileSync(path.join(__dirname, "..", "jobs", "networkDiscovery.js"), "utf8");
  assert.match(discovery, /network/i);
  const devicesRoutes = fs.readFileSync(path.join(__dirname, "..", "routes", "devicesRoutes.js"), "utf8");
  assert.match(devicesRoutes, /network-map/);
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /network-map/, "server still mounts the network-map routes");
});

test("Billing & Payment History still renders date, amount, method, TrxID and status", () => {
  assert.match(profile, /date\(x\.date\)/);
  assert.match(profile, /Number\(x\.amount\|\|0\)\.toFixed\(2\)/);
  assert.match(profile, /esc\(x\.method/);
  assert.match(profile, /esc\(x\.trxId/);
  assert.match(profile, /esc\(x\.status/);
});

test("no scheduled or retention job deletes billing or payment history", () => {
  const bad = /DELETE FROM (transactions|audit_logs)/i;
  // Sanity: the matcher must catch the forbidden statements.
  assert.ok(bad.test("DELETE FROM transactions WHERE id=1"));
  assert.ok(bad.test("delete from audit_logs where customer_id=2"));
  // Scope is deliberate: jobs/*.js + server.js (scheduled/retention work).
  // controllers/customerController.js is NOT scanned: removeCustomer deletes
  // a whole customer's rows on purpose when the customer itself is deleted.
  const scanned = fs.readdirSync(path.join(__dirname, "..", "jobs"))
    .filter((f) => f.endsWith(".js"))
    .map((f) => path.join(__dirname, "..", "jobs", f));
  scanned.push(path.join(__dirname, "..", "server.js"));
  assert.ok(scanned.length >= 8, "expected the jobs directory plus server.js");
  for (const file of scanned) {
    const source = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(source, bad, path.basename(file) + " must never delete billing/payment history");
  }
  // The notification retention job is allow-listed to non-financial tables only.
  const retention = fs.readFileSync(path.join(__dirname, "..", "jobs", "notificationHistoryCleanup.js"), "utf8");
  assert.match(retention, /"sms_delivery_logs","email_outbox"/);
});

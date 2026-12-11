"use strict";

// P1-12: a tenant that has not set a support phone or office address must
// never show the root tenant's phone (01339932887) or office address
// (Maligaon, Sarkar Para, Atwari, Panchagarh). Contact details fall back
// to "" and the helpline UI hides; the root tenant keeps its own values.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ejs = require("ejs");

const ROOT_PHONE = "01339932887";
const ROOT_ADDRESS = "Maligaon, Sarkar Para, Atwari, Panchagarh";

const TENANT_BRAND = {
  company_name: "Riding ISP",
  support_phone: "",
  whatsapp_number: "",
  office_address: "",
  support_hours: "09:00 AM – 06:00 PM",
  footer_copyright: "© 2026 Riding ISP. All Rights Reserved.",
  favicon_url: ""
};

test("portal renders no root phone or helpline links for a tenant without a support phone", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "views", "portal.ejs"), "utf8");
  const out = ejs.render(src, { brandSettings: TENANT_BRAND }, { filename: "views/portal.ejs" });
  assert.ok(!out.includes(ROOT_PHONE), "tenant portal must not show the root helpline");
  assert.ok(!out.includes('id="helpline-call"'), "helpline call link must hide when no phone is set");
  assert.ok(!out.includes('id="helpline-whatsapp"'), "WhatsApp button must hide when no number is set");
  assert.ok(!out.includes('class="ph"'), "call button must hide when no phone is set");
  assert.ok(!out.includes('id="footer-helpline"'), "footer helpline must hide when no phone is set");
  assert.ok(!out.includes('href="tel:">'), "no empty tel: link may render");
});

test("portal keeps the root tenant's own phone when it is set", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "views", "portal.ejs"), "utf8");
  const out = ejs.render(src, {
    brandSettings: { ...TENANT_BRAND, company_name: "FAZ NETWORK", support_phone: ROOT_PHONE, whatsapp_number: "8801339932887" }
  }, { filename: "views/portal.ejs" });
  assert.ok(out.includes(ROOT_PHONE));
  assert.ok(out.includes('id="helpline-call"'));
});

test("homepage renders no root phone or office address for a tenant without them", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "views", "index.ejs"), "utf8");
  const out = ejs.render(src, {
    brandSettings: TENANT_BRAND, officeAddress: "", helpline: "", packages: []
  }, { filename: "views/index.ejs" });
  assert.ok(!out.includes(ROOT_PHONE), "tenant homepage must not show the root helpline");
  assert.ok(!out.includes(ROOT_ADDRESS), "tenant homepage must not show the root office address");
  assert.ok(!out.includes("Helpline:"), "helpline line must hide when no phone is set");
  assert.ok(!out.includes('href="tel:"'), "no empty tel: link may render");
});

test("self-care dashboard and server never fall back to the root phone", () => {
  const dashboard = fs.readFileSync(path.join(__dirname, "..", "views", "customer-dashboard.ejs"), "utf8");
  assert.ok(!dashboard.includes(ROOT_PHONE), "dashboard must not hardcode the root phone");
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.ok(!server.includes('HELPLINE_PHONE||"01339932887"'), "homepage helpline must come from brand settings, not an env default");
  assert.ok(!server.includes('OFFICE_ADDRESS||"Maligaon'), "homepage address must come from brand settings, not an env default");
});

"use strict";
// Hotspot captive-portal device-context preservation.
// The /login.html redirect used to drop the MikroTik query string, so the
// portal never learned the device MAC and every voucher / TrxID /
// existing-login submit failed client-side with the "device not
// identified" warning before any network call. These tests prove:
//  (a) /login.html redirects to /portal WITH the full query string
//      (live check against the real server.js, no live DB needed);
//  (b) /portal reads the MikroTik parameters from the URL, persists them
//      in sessionStorage across reloads, and wires the hidden MikroTik
//      login form from the preserved values (node:vm with a mocked DOM,
//      same style as test/captive-portal-engine.test.js);
//  (c) a voucher PIN submit carries the preserved MAC and the client
//      guard fires ONLY when the device context is genuinely absent;
//  (d) the router login template and the admin snippet forward the full
//      context to /portal on the current domain.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ejs = require("ejs");
const { spawn } = require("node:child_process");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const portal = read("views/portal.ejs");
const routerPage = read("docs/router-hotspot-login.html");
const admin = read("views/admin.ejs");
const serverSrc = read("server.js");

const WARNING = "ডিভাইস শনাক্ত করা যায়নি। অনুগ্রহ করে FAZ NETWORK Wi-Fi লগইন পেজ থেকে চেষ্টা করুন।";
const GATEWAY_ERROR = "হটস্পট গেটওয়ে পাওয়া যায়নি। অনুগ্রহ করে হটস্পট ওয়াইফাইয়ে সংযুক্ত আছেন কিনা নিশ্চিত করুন।";
const MAC = "AA:BB:CC:DD:EE:FF";
const LOGIN_URL = "https://192.168.88.1/login";
const QUERY = "?mac=" + encodeURIComponent(MAC)
  + "&ip=10.10.10.2"
  + "&link-login-only=" + encodeURIComponent(LOGIN_URL)
  + "&link-orig=" + encodeURIComponent("https://example.com/start")
  + "&chap-id=1&chap-challenge=abc123";

const BRAND = {
  company_name: "FAZ NETWORK",
  logo_url: "",
  favicon_url: "",
  support_phone: "01339932887",
  whatsapp_number: "8801339932887",
  office_address: "Maligaon, Sarkar Para, Atwari, Panchagarh",
  support_hours: "09:00 AM – 06:00 PM (7 Days a Week / Daily)",
  footer_copyright: "© {year} {company_name}. All Rights Reserved.",
};

// ---- live server (real server.js in a child process, dummy DATABASE_URL) ----
async function startServer() {
  const port = 32200 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: "postgres://portal-test:portal-test@127.0.0.1:1/portal_test", PORT: String(port), WHATSAPP_ENABLED: "false" },
    stdio: "ignore",
  });
  const base = "http://127.0.0.1:" + port;
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const res = await fetch(base + "/healthz");
      if (res.ok) return { child, base };
    } catch (error) { /* not up yet */ }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error("portal test server did not answer /healthz in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise((resolve) => { child.once("exit", () => resolve(true)); }),
    new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  if (!exited) child.kill("SIGKILL");
}

test("live: /login.html redirects to /portal with the full MikroTik query string preserved", async () => {
  const { child, base } = await startServer();
  try {
    const full = await fetch(base + "/login.html" + QUERY, { redirect: "manual" });
    assert.equal(full.status, 302);
    assert.equal(full.headers.get("location"), "/portal" + QUERY);
    const bare = await fetch(base + "/login.html", { redirect: "manual" });
    assert.equal(bare.status, 302);
    assert.equal(bare.headers.get("location"), "/portal");
    const extra = await fetch(base + "/login.html?mac=AA%3ABB%3ACC%3ADD%3AEE%3AFF&foo=bar", { redirect: "manual" });
    assert.equal(extra.status, 302);
    assert.equal(extra.headers.get("location"), "/portal?mac=AA%3ABB%3ACC%3ADD%3AEE%3AFF&foo=bar",
      "an arbitrary extra parameter must be forwarded too — the redirect forwards whatever arrived");
    const portalPage = await fetch(base + "/portal" + QUERY);
    assert.equal(portalPage.status, 200);
    const html = await portalPage.text();
    assert.ok(html.includes('id="portal-mikrotik-login"'), "/portal must render the MikroTik login form");
  } finally {
    await stopServer(child);
  }
});

test("server.js keeps the /login.html redirect registered before express.static", () => {
  assert.ok(serverSrc.includes("req.originalUrl"), "the redirect must read the original URL with its query string");
  const at = serverSrc.indexOf('app.get("/login.html"');
  const staticAt = serverSrc.indexOf("express.static(");
  assert.ok(at > 0 && staticAt > 0 && at < staticAt,
    "/login.html redirect must be registered BEFORE express.static so the stale page is never served");
});

// ---- portal.ejs source assertions ----
test("portal no longer ships literal MikroTik $(...) values in a submittable form", () => {
  assert.equal(/\$\((mac|ip|link-login-only|link-orig|chap-id|chap-challenge)\)/.test(portal), false,
    "portal.ejs must not contain a literal $(...) MikroTik value anywhere");
  const formStart = portal.indexOf('id="portal-mikrotik-login"');
  const form = portal.slice(formStart, portal.indexOf("</form>", formStart));
  assert.equal(form.includes("action="), false,
    "the MikroTik form action must be set from JS at runtime, never from a literal in markup");
  assert.ok(form.includes('id="portal-mt-dst"'), "the dst hidden input must have an id so JS can set it from link-orig");
});

test("portal JS reads and persists the full MikroTik context", () => {
  for (const key of ["mac", "ip", "link-login-only", "link-login", "chap-id", "chap-challenge", "dst", "link-orig"]) {
    assert.ok(portal.includes('"' + key + '"'), "portal JS must read the " + key + " parameter");
  }
  assert.ok(portal.includes("sessionStorage"), "portal must persist the device context in sessionStorage");
  assert.ok(portal.includes("faz-portal-context"), "portal must use a sessionStorage key for the device context");
  assert.ok(portal.includes("function readPortalContext"), "portal must have a context read/restore function");
  assert.ok(portal.includes("function portalLoginUrl"), "portal must resolve the login URL from the preserved context");
});

test("portal tab switches do not touch the preserved device context", () => {
  const fn = portal.slice(portal.indexOf("function switchTab"), portal.indexOf('document.querySelectorAll(".tab-btn")'));
  assert.equal(fn.includes("deviceMac"), false, "switchTab must not clear deviceMac");
  assert.equal(fn.includes("portalContext"), false, "switchTab must not clear the preserved context");
  assert.equal(fn.includes("sessionStorage"), false, "switchTab must not clear sessionStorage");
});

// ---- portal.ejs behaviour in a mocked DOM (node:vm) ----
function makeElement() {
  const el = {
    value: "", textContent: "", innerHTML: "", className: "", src: "", href: "", action: "",
    disabled: false, hidden: false, checked: false, srcObject: null,
    dataset: {}, style: {}, submitted: false, submitCount: 0, _handlers: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener(type, fn) { this._handlers[type] = fn; },
    removeEventListener() {},
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    appendChild() {}, replaceChildren() {}, focus() {}, click() {}, blur() {},
    scrollIntoView() {}, pause() {}, play() { return Promise.resolve(); },
    getTracks() { return []; },
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    submit() { this.submitted = true; this.submitCount += 1; },
  };
  return el;
}

function jsonResponse(body, ok = true) {
  return { ok, status: ok ? 200 : 400, json: async () => body };
}

// Runs the rendered portal <script> with a mocked DOM. `search` is the
// page URL query; `storedContext` pre-seeds sessionStorage (a reload that
// dropped the query); `fetchRoute` answers API calls, anything else stays
// pending so renderPortalConfig / runDeviceLookup never run.
function runPortal({ search = "", storedContext = null, fetchRoute = null } = {}) {
  const rendered = ejs.render(portal, { brandSettings: BRAND }, { filename: path.join(root, "views", "portal.ejs") });
  const scriptSrc = rendered.split("<script>").pop().split("</script>")[0];
  assert.ok(scriptSrc.includes("resolveDeviceMac"), "portal script must contain resolveDeviceMac");
  const elements = new Map();
  const store = new Map();
  if (storedContext) store.set("faz-portal-context", JSON.stringify(storedContext));
  const sessionStorage = {
    getItem(key) { return store.has(key) ? store.get(key) : null; },
    setItem(key, value) { store.set(key, String(value)); },
    removeItem(key) { store.delete(key); },
    clear() { store.clear(); },
  };
  const fetchCalls = [];
  const fetchStub = async (url, options = {}) => {
    fetchCalls.push({ url: String(url), options });
    if (fetchRoute) {
      const routed = fetchRoute(String(url), options);
      if (routed) return routed;
    }
    return new Promise(() => {});
  };
  const sandbox = {
    console,
    URL, URLSearchParams,
    location: { search },
    sessionStorage,
    document: {
      title: "",
      body: makeElement(),
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeElement());
        return elements.get(id);
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      createElement() { return makeElement(); },
    },
    navigator: {},
    fetch: fetchStub,
    setTimeout() { return 0; },
    clearTimeout() {},
    setInterval() { return 0; },
    clearInterval() {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scriptSrc, sandbox, { filename: "views/portal.ejs script" });
  return { ctx: sandbox, elements, store, fetchCalls, el: (id) => {
    if (!elements.has(id)) elements.set(id, makeElement());
    return elements.get(id);
  } };
}

test("portal keeps the MikroTik context from the URL on load and wires the MikroTik form", () => {
  const { ctx, store, el } = runPortal({ search: QUERY });
  assert.equal(ctx.deviceMac, MAC, "deviceMac must come from ?mac=");
  assert.equal(el("portal-router-mac").value, MAC, "the hidden MAC input must hold the preserved MAC");
  assert.equal(el("portal-mikrotik-login").action, LOGIN_URL, "the form action must be the preserved link-login-only");
  assert.equal(el("portal-mt-dst").value, "https://example.com/start", "the dst input must be the preserved link-orig");
  assert.equal(ctx.portalContext["link-login-only"], LOGIN_URL);
  assert.equal(ctx.portalContext.ip, "10.10.10.2");
  assert.equal(ctx.portalContext["chap-id"], "1");
  assert.equal(ctx.portalContext["chap-challenge"], "abc123");
  const saved = JSON.parse(store.get("faz-portal-context"));
  assert.equal(saved.mac, MAC, "the context must be persisted in sessionStorage");
  assert.equal(saved["link-login-only"], LOGIN_URL);
});

test("portal restores the context from sessionStorage after a reload that dropped the query", () => {
  const first = runPortal({ search: QUERY });
  const saved = JSON.parse(first.store.get("faz-portal-context"));
  const reloaded = runPortal({ search: "", storedContext: saved });
  assert.equal(reloaded.ctx.deviceMac, MAC, "deviceMac must be restored from sessionStorage");
  assert.equal(reloaded.el("portal-mikrotik-login").action, LOGIN_URL, "the form action must be restored too");
  assert.equal(reloaded.el("portal-mt-dst").value, "https://example.com/start");
});

test("portal reports no device only when the context is genuinely absent", () => {
  const { ctx } = runPortal({ search: "" });
  assert.equal(ctx.deviceMac, "");
  assert.equal(ctx.resolveDeviceMac(), "");
});

test("postMikrotikLogin submits to the preserved login URL, and refuses without one", () => {
  const withContext = runPortal({ search: QUERY });
  withContext.ctx.postMikrotikLogin(MAC);
  assert.equal(withContext.el("portal-mikrotik-login").submitted, true, "the form must submit once the claim succeeds");
  assert.equal(withContext.el("portal-mikrotik-login").action, LOGIN_URL);
  assert.equal(withContext.el("portal-mt-user").value, MAC);
  assert.equal(withContext.el("portal-mt-pass").value, MAC);

  const withoutContext = runPortal({ search: "" });
  withoutContext.ctx.postMikrotikLogin(MAC);
  assert.equal(withoutContext.el("portal-mikrotik-login").submitted, false,
    "without a preserved login URL the form must NOT submit to a bogus action");
  assert.equal(withoutContext.el("result").textContent, GATEWAY_ERROR);
});

test("voucher claim posts the preserved MAC; the guard fires only with no device context", async () => {
  const fetchRoute = (url) => {
    if (url.includes("/api/hotspot-auth/claim-voucher")) return jsonResponse({ success: true, username: MAC });
    return null;
  };
  const withContext = runPortal({ search: QUERY, fetchRoute });
  withContext.el("voucher-pin").value = "abcd1234";
  withContext.el("voucher-phone").value = "01712345678";
  withContext.el("voucher-name").value = "Karim";
  const ok = await withContext.ctx.submitVoucherClaim();
  assert.equal(ok, true, "the claim must succeed when the device context is present");
  const claimCall = withContext.fetchCalls.find((call) => call.url.includes("/api/hotspot-auth/claim-voucher"));
  assert.ok(claimCall, "the claim must POST to claim-voucher");
  const body = JSON.parse(claimCall.options.body);
  assert.equal(body.mac, MAC, "the claim must carry the preserved MAC");
  assert.equal(body.pin, "ABCD1234");
  assert.equal(body.phone, "01712345678");
  assert.equal(body.customer_name, "Karim");

  const withoutContext = runPortal({ search: "", fetchRoute });
  withoutContext.el("voucher-pin").value = "abcd1234";
  withoutContext.el("voucher-phone").value = "01712345678";
  withoutContext.el("voucher-name").value = "Karim";
  const failed = await withoutContext.ctx.submitVoucherClaim();
  assert.equal(failed, false, "the claim must fail fast with no device context");
  assert.equal(withoutContext.el("result").textContent, WARNING, "the plain device warning must be shown");
  assert.equal(withoutContext.fetchCalls.some((call) => call.url.includes("/api/hotspot-auth/claim-voucher")), false,
    "no claim request may go out without a MAC");
});

test("TrxID claim-code submit is guarded like the other submits and carries the preserved MAC", async () => {
  const fetchRoute = (url) => {
    if (url.includes("/api/hotspot-auth/activate")) return jsonResponse({ success: true, username: MAC });
    return null;
  };
  const withoutContext = runPortal({ search: "", fetchRoute });
  withoutContext.el("claim-code").value = "8A7B6C5D";
  withoutContext.el("claim-phone").value = "01712345678";
  withoutContext.el("claim-name").value = "Karim";
  await withoutContext.el("claim-code-submit")._handlers.click();
  assert.equal(withoutContext.el("result").textContent, WARNING, "the claim-code submit must fail fast with the same warning");
  assert.equal(withoutContext.fetchCalls.some((call) => call.url.includes("/api/hotspot-auth/activate")), false,
    "no activate request may go out without a MAC");

  const withContext = runPortal({ search: QUERY, fetchRoute });
  withContext.el("claim-code").value = "8a7b6c5d";
  withContext.el("claim-phone").value = "01712345678";
  withContext.el("claim-name").value = "Karim";
  await withContext.el("claim-code-submit")._handlers.click();
  const activateCall = withContext.fetchCalls.find((call) => call.url.includes("/api/hotspot-auth/activate"));
  assert.ok(activateCall, "the claim must POST to activate when the context is present");
  const body = JSON.parse(activateCall.options.body);
  assert.equal(body.mac, MAC, "the claim must carry the preserved MAC");
  assert.equal(body.trxId, "8A7B6C5D", "the TrxID must be upper-cased");
});

test("tab switches keep the preserved device context", () => {
  const { ctx } = runPortal({ search: QUERY });
  ctx.switchTab("voucher");
  ctx.switchTab("existing");
  assert.equal(ctx.deviceMac, MAC);
  assert.equal(ctx.portalContext["link-login-only"], LOGIN_URL);
});

// ---- backend MAC gate on claim-voucher ----
test("backend: claim-voucher rejects a missing MAC with 400 INVALID_MAC, and accepts a present MAC past the gate", async () => {
  const controller = require("../controllers/hotspotAuthController");
  const mikrotik = require("../services/mikrotikService");
  const rateLimit = require("../services/hotspotAuthRateLimit");
  rateLimit.__resetForTests();
  const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });

  const missing = response();
  await controller.claimVoucher({ ip: "10.0.0.60", body: { pin: "ABCD1234" } }, missing);
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.body.code, "INVALID_MAC");

  const originalOnNetwork = mikrotik.isDeviceOnNetwork;
  mikrotik.isDeviceOnNetwork = async () => false;
  try {
    const absent = response();
    await controller.claimVoucher({ ip: "10.0.0.60", body: { pin: "ABCD1234", mac: MAC } }, absent);
    assert.equal(absent.statusCode, 403);
    assert.equal(absent.body.code, "MAC_NOT_ON_NETWORK",
      "a present MAC must pass the INVALID_MAC gate and reach the on-network check");
  } finally {
    mikrotik.isDeviceOnNetwork = originalOnNetwork;
  }
});

// ---- router template + admin snippet ----
test("router page forwards the full MikroTik context to /portal", () => {
  assert.ok(routerPage.includes('var target = "https://__PANEL_HOST__/portal"'), "the fallback target must be /portal on the operator's panel host placeholder");
  assert.equal(routerPage.includes('var target = "https://faznetwork.com/portal"'), false, "the fallback target must not hardcode the root host");
  for (const variable of ["$(mac)", "$(ip)", "$(link-login-only)", "$(link-orig)", "$(chap-id)", "$(chap-challenge)"]) {
    assert.ok(routerPage.includes(variable), "the fallback target must forward " + variable);
  }
  assert.equal(routerPage.includes("https://faznetwork.com/login.html"), false, "no router link may still point at /login.html");
  assert.ok(routerPage.includes('id="buy-portal-link"'), "the Buy button needs an id so JS can set its href");
  assert.ok(routerPage.includes('"buy-portal-link", "portal-link", "portal-fallback-link"'),
    "all three Buy Package links must be pointed at the portal with the handoff parameters");
  assert.ok(routerPage.includes('encodeURIComponent("$(link-login-only)")'), "the Buy links must carry link-login-only");
  assert.ok(routerPage.includes('encodeURIComponent("$(link-orig)")'), "the Buy links must carry link-orig");
});

test("admin MikroTik snippet points at the tenant portal host with the full query string", () => {
  assert.ok(admin.includes("<%= portalBaseUrl %>/portal?mac=$(mac)"), "the snippet must target /portal on the current tenant domain");
  assert.equal(admin.includes("https://faznetwork.com/portal?mac=$(mac)"), false, "the snippet must not hardcode the root host");
  assert.equal(admin.includes("faznetwork-web.onrender.com/login.html"), false, "the snippet must not reference the stale onrender login.html");
  assert.ok(admin.includes("chap-id=$(chap-id)"), "the snippet must forward chap-id");
  assert.ok(admin.includes("chap-challenge=$(chap-challenge)"), "the snippet must forward chap-challenge");
});

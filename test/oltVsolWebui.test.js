"use strict";
// VSOL EPON Web UI (HTTPS/HTTP) protocol: authentication, Test Connection,
// Sync ONUs (RX power + status), Auto-Match via learned MACs, diagnostics,
// and the SNMP-path regression. The VSOL Web UI is MOCKED by local HTTP /
// HTTPS servers in this file that serve canned login + OPM Diag + MAC-table
// HTML. No live DB, no live OLT, no live network beyond 127.0.0.1.
//
// NOTE on the mock: the login URL, form field names and OPM Diag page
// paths of the real VSOL firmware are NOT verified against a live OLT.
// The mock serves the standard paths the adapter tries first
// (login form at /, OPM Diag at /onu_opm_diag.html, MAC table at
// /mac_table.html); the adapter itself parses whatever form/table the
// page actually contains and reports an unrecognised structure as a
// diagnostic instead of inventing rows.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { loginWebui, parseLoginForm, detectLoginFields } = require("../services/olt/transports/webui");
const vsolWebui = require("../services/olt/vsolWebui");
const { pollDevice, testDevice } = require("../services/olt");
const { matchOnusToCustomers } = require("../services/olt/autoMatch");
const {
  getVendorProfile,
  protocolVerificationStatus,
  normalizeProtocol
} = require("../services/olt/vendors");

const LOGIN_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<h1>VSOL EPON OLT</h1>
<form action="/login" method="post">
<input type="hidden" name="csrf_token" value="mock-csrf-123">
<label>Username <input type="text" name="username" value=""></label>
<label>Password <input type="password" name="password" value=""></label>
<input type="submit" value="Login">
</form></body></html>`;

const NO_FORM_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title></head><body>
<h1>VSOL EPON OLT</h1><p>Welcome. This firmware build serves no login form here.</p>
</body></html>`;

const DASHBOARD_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title></head><body>
<h1>VSOL EPON OLT — Status</h1><p>System uptime 12 days.</p>
</body></html>`;

// OPM Diag table, matching the documented columns (docs/universal-network-discovery.md):
// ONU ID, MAC Address, Description, Distance, Temperature, Supply Voltage,
// TX Bias Current, TX Power, RX Power (dBm), plus a Status column and a PON selector.
const ONU_HTML = `<!DOCTYPE html><html><head><title>OPM Diag</title></head><body>
<h1>ONU OPM Diag</h1><label>PON <select><option selected>PON1</option><option>PON2</option></select></label>
<button>Refresh</button>
<table>
<tr><th>ONU ID</th><th>MAC Address</th><th>Description</th><th>Distance</th><th>Temperature</th><th>Supply Voltage</th><th>TX Bias Current</th><th>TX Power</th><th>RX Power (dBm)</th><th>Status</th></tr>
<tr><td>EPON0/1:2</td><td>aa:bb:cc:dd:ee:02</td><td>cust-a</td><td>1200</td><td>45</td><td>3.3</td><td>12.5</td><td>2.10 dBm</td><td>-20.50 dBm</td><td>Online</td></tr>
<tr><td>EPON0/1:3</td><td>aa:bb:cc:dd:ee:03</td><td>cust-b</td><td>950</td><td>44</td><td>3.3</td><td>11.0</td><td>1.80 dBm</td><td></td><td>Offline</td></tr>
<tr><td>EPON0/1:4</td><td>aa:bb:cc:dd:ee:04</td><td>cust-c</td><td>1500</td><td>46</td><td>3.3</td><td>13.0</td><td>2.50 dBm</td><td>not-a-number</td><td>Online</td></tr>
<tr><td>EPON0/2:1</td><td>aa:bb:cc:dd:ee:05</td><td>cust-d</td><td>800</td><td>43</td><td>3.3</td><td>10.0</td><td>1.20 dBm</td><td>-27.33 dBm</td><td>Online</td></tr>
</table></body></html>`;

const MAC_HTML = `<!DOCTYPE html><html><head><title>MAC Table</title></head><body>
<h1>Learned MAC Table</h1>
<table>
<tr><th>ONU ID</th><th>Learned MAC</th></tr>
<tr><td>EPON0/1:2</td><td>11:22:33:44:55:66</td></tr>
<tr><td>EPON0/1:2</td><td>11:22:33:44:55:67</td></tr>
<tr><td>EPON0/2:1</td><td>99:88:77:66:55:44</td></tr>
</table></body></html>`;

function createMockServer({ loginForm = true, onuPages = true, macPages = true } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const authed = String(req.headers.cookie || "").includes("session=webui-ok");
    if (req.method === "POST" && url.pathname === "/login") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        if (params.get("username") === "admin" && params.get("password") === "oltpass") {
          res.writeHead(302, { "Set-Cookie": "session=webui-ok; Path=/; HttpOnly", Location: "/index.html" });
          res.end();
        } else {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(loginForm ? LOGIN_HTML : NO_FORM_HTML);
        }
      });
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    if (url.pathname === "/" || url.pathname === "/login.html" || url.pathname === "/login") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(loginForm ? LOGIN_HTML : NO_FORM_HTML);
      return;
    }
    if (url.pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(loginForm ? DASHBOARD_HTML : NO_FORM_HTML);
      return;
    }
    if (!authed) {
      res.writeHead(302, { Location: "/" });
      res.end();
      return;
    }
    if (onuPages && url.pathname === "/onu_opm_diag.html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(ONU_HTML);
      return;
    }
    if (macPages && url.pathname === "/mac_table.html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(MAC_HTML);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found: " + url.pathname);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function webuiDevice(port, overrides = {}) {
  return {
    vendor: "VSOL",
    technology: "epon",
    management_ip: "127.0.0.1",
    managementIp: "127.0.0.1",
    management_port: port,
    managementPort: port,
    management_username: "admin",
    managementUsername: "admin",
    management_password: "oltpass",
    managementPassword: "oltpass",
    protocol: "web-http",
    ...overrides
  };
}

const servers = [];
async function startMock(options) {
  const entry = await createMockServer(options);
  servers.push(entry.server);
  return entry;
}
test.after(() => {
  for (const server of servers) {
    try { server.close(); } catch (_) { /* already closed */ }
  }
});

test("registry: VSOL EPON lists web-https/web-http as protocols, verified for SNMP only", () => {
  const profile = getVendorProfile("vsol", "epon");
  assert.ok(profile.protocols.includes("web-https"));
  assert.ok(profile.protocols.includes("web-http"));
  assert.ok(profile.protocols.includes("snmp"));
  assert.equal(profile.verified, true, "SNMP path keeps verified:true");
  assert.equal(profile.webuiVerified, false);
  assert.equal(protocolVerificationStatus(profile, "snmp"), "verified");
  assert.equal(protocolVerificationStatus(profile, "web-https"), "needs_verification");
  assert.equal(protocolVerificationStatus(profile, "web-http"), "needs_verification");
  assert.equal(normalizeProtocol("web-http"), "web-http");
  assert.equal(normalizeProtocol("bogus"), "snmp");
  assert.equal(normalizeProtocol(undefined), "snmp");
});

test("login form parser: finds the form, its action, hidden CSRF field, username/password fields", () => {
  const form = parseLoginForm(LOGIN_HTML);
  assert.ok(form, "a login form must be found");
  assert.equal(form.action, "/login");
  assert.equal(form.method, "post");
  const csrf = form.fields.find((f) => f.name === "csrf_token");
  assert.ok(csrf, "hidden fields must be carried (CSRF token)");
  assert.equal(csrf.value, "mock-csrf-123");
  const detected = detectLoginFields(form);
  assert.deepEqual(detected, { usernameField: "username", passwordField: "password" });
  assert.equal(parseLoginForm(NO_FORM_HTML), null, "a page with no form parses to null");
  assert.equal(parseLoginForm("<html><body>no form at all</body></html>"), null);
});

test("(a) authentication: correct credentials issue a session cookie; wrong password is authOk:false with status + path", async () => {
  const { port } = await startMock();
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  const ok = await loginWebui({ ...base, username: "admin", password: "oltpass" });
  assert.match(ok.cookie, /session=webui-ok/, "a session cookie must be issued");
  assert.equal(ok.loginPath, "/login");

  await assert.rejects(
    loginWebui({ ...base, username: "admin", password: "wrong-password" }),
    (error) => {
      assert.equal(error.authOk, false, "wrong credentials must report authOk:false");
      assert.match(error.message, /\/login/, "diagnostic must name the login path tried");
      assert.match(error.message, /HTTP 200/, "diagnostic must carry the HTTP status");
      return true;
    }
  );
});

test("(b) Test OLT Connection over Web UI (facade): reachable, protocol web-http, PON/ONU counts, needs_verification marker", async () => {
  const { port } = await startMock();
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.reachable, true);
  assert.equal(result.protocol, "web-http");
  assert.equal(result.authOk, true);
  assert.equal(result.vendor, "vsol");
  assert.equal(result.technology, "epon");
  assert.equal(result.ponPortsDetected, 2, "PON1 and PON2 must both be detected");
  assert.equal(result.onuCount, 4);
  assert.equal(result.error, null);
  assert.equal(result.verified, false, "the Web UI result must NOT claim verified");
  assert.equal(result.protocolVerification, "needs_verification");
  assert.ok(result.checkedAt);
});

test("(c) Sync ONUs over Web UI (facade): PON port, ONU ID, MAC, status and RX power — missing/unparseable RX is null", async () => {
  const { port } = await startMock();
  const result = await pollDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.protocol, "web-http");
  assert.equal(result.protocolVerification, "needs_verification");
  assert.equal(result.verified, false);
  assert.equal(result.onuCount, 4);
  assert.equal(result.ponPortsDetected, 2);
  const byId = new Map(result.readings.map((r) => [r.onuId, r]));

  const first = byId.get("EPON0/1:2");
  assert.equal(first.onuMac, "aa:bb:cc:dd:ee:02");
  assert.equal(first.ponPort, "EPON0/1");
  assert.equal(first.status, "online");
  assert.equal(first.rxPowerDbm, -20.5);
  assert.equal(first.txPowerDbm, 2.1);
  assert.equal(first.sourceAgent, "faznetwork-vsol-v1600d4-webui");
  assert.ok(first.observedAt);
  assert.deepEqual(first.raw.clientMacs, ["11:22:33:44:55:66", "11:22:33:44:55:67"]);

  const offline = byId.get("EPON0/1:3");
  assert.equal(offline.status, "offline");
  assert.equal(offline.rxPowerDbm, null, "an empty RX cell must be null, never invented");
  assert.equal(offline.txPowerDbm, 1.8);

  const unparseable = byId.get("EPON0/1:4");
  assert.equal(unparseable.rxPowerDbm, null, "an unparseable RX cell must be null, never invented");
  assert.equal(unparseable.status, "online");

  const secondPon = byId.get("EPON0/2:1");
  assert.equal(secondPon.ponPort, "EPON0/2");
  assert.equal(secondPon.rxPowerDbm, -27.33);
  assert.deepEqual(secondPon.raw.clientMacs, ["99:88:77:66:55:44"]);
});

test("(c2) getMacTable: no recognised MAC page returns an empty table with a diagnostic note, not invented MACs", async () => {
  const { port } = await startMock({ macPages: false });
  const table = await vsolWebui.getMacTable(webuiDevice(port));
  assert.deepEqual(table.macs, []);
  assert.deepEqual(table.macsByOnu, {});
  assert.match(table.note, /No learned-MAC page recognised/, "the note must say the MAC page was not recognised");
  const poll = await pollDevice(webuiDevice(port));
  assert.equal(poll.onuCount, 4, "the poll still succeeds without a MAC table");
  assert.match(poll.macTableNote || "", /No learned-MAC page recognised/);
  assert.deepEqual(poll.readings.find((r) => r.onuId === "EPON0/1:2").raw.clientMacs, []);
});

test("(d) Auto-Match against MikroTik caller-id: a learned MAC matching a live PPPoE caller-id matches; a non-matching MAC does not", async () => {
  const { port } = await startMock();
  const { readings } = await pollDevice(webuiDevice(port));
  const customers = [
    { id: 1, username: "cust-a", router_mac: null, onu_mac: null },
    { id: 2, username: "cust-d", router_mac: null, onu_mac: null }
  ];
  const pppoeSessions = [
    { username: "cust-a", callerId: "11:22:33:44:55:66" },
    { username: "cust-d", callerId: "aa:aa:aa:aa:aa:aa" }
  ];
  const result = matchOnusToCustomers({ onus: readings, customers, pppoeSessions });
  const matchedByOnu = new Map(result.matched.map((m) => [m.onuId, m]));
  const matched = matchedByOnu.get("EPON0/1:2");
  assert.ok(matched, "EPON0/1:2 must match via its learned MAC == PPPoE caller-id");
  assert.equal(matched.customer.id, 1);
  assert.equal(matched.evidence.rule, "learned_mac_pppoe_caller_id");
  assert.equal(matched.evidence.learnedMac, "11:22:33:44:55:66");
  const unmatchedIds = result.unmatchedOnus.map((u) => u.onu.onuId);
  assert.ok(unmatchedIds.includes("EPON0/2:1"), "a learned MAC with no matching caller-id must NOT match");
  assert.ok(unmatchedIds.includes("EPON0/1:3"), "an ONU with no learned MACs and no ONU MAC must not match");
});

test("(e) diagnostic path: a login page with no usable form returns a clear diagnostic (status + path), not a generic failure", async () => {
  const { port } = await startMock({ loginForm: false });
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, false);
  assert.equal(result.protocol, "web-http");
  assert.match(result.error, /login page structure not recognised/i);
  assert.match(result.error, /HTTP 200/, "diagnostic must carry the HTTP status");
  assert.match(result.error, /\//, "diagnostic must name a path that was tried");
  assert.equal(result.authOk, null, "an unrecognised page is not an auth failure");
});

test("(e2) diagnostic path: login works but no OPM Diag page is recognised — diagnostic names the paths tried", async () => {
  const { port } = await startMock({ onuPages: false });
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, false);
  assert.equal(result.protocol, "web-http");
  assert.match(result.error, /OPM Diag page structure not recognised/i);
  assert.match(result.error, /onu_opm_diag\.html/);
  assert.match(result.error, /HTTP 404/);
});

test("(f) regression: protocol snmp (or no protocol) still routes to the SNMP path, unchanged", async () => {
  // Unreachable host on an unused port: the SNMP walk must time out
  // cleanly and the result must still report protocol 'snmp'.
  const snmpDevice = {
    vendor: "VSOL",
    technology: "epon",
    management_ip: "127.0.0.1",
    management_port: 11619,
    protocol: "snmp"
  };
  const snmp = await testDevice(snmpDevice, { timeoutMs: 1000 });
  assert.equal(snmp.protocol, "snmp");
  assert.equal(snmp.reachable, false);
  assert.equal(snmp.supported, true);

  const noProtocol = await testDevice({ ...snmpDevice, protocol: undefined }, { timeoutMs: 1000 });
  assert.equal(noProtocol.protocol, "snmp", "an unset protocol must default to SNMP");
  assert.equal(noProtocol.reachable, false);
});

// --- HTTPS (self-signed) -------------------------------------------------
// The HTTPS path is exercised for real when openssl is available: a
// self-signed certificate is generated in-process and served by a local
// HTTPS server, proving the adapter accepts a self-signed certificate
// scoped to the configured OLT host. When openssl is unavailable the
// test asserts the transport-level behaviour instead (the adapter builds
// an https URL for web-https and passes rejectUnauthorized:false only to
// that device's own request) and says so.
let httpsCert = null;
try {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsol-webui-https-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath,
    "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1"
  ], { stdio: "ignore" });
  httpsCert = { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
} catch (_) {
  httpsCert = null;
}

test("(b2) Web UI over HTTPS with a self-signed certificate (scoped acceptance for the OLT host only)", async (t) => {
  if (!httpsCert) {
    t.skip("openssl is not available in this environment, so no self-signed certificate could be generated; asserting transport-level HTTPS behaviour instead");
    const { buildUrl } = require("../services/olt/transports/webui");
    assert.equal(buildUrl({ scheme: "https", host: "127.0.0.1", port: 1101, path: "/" }), "https://127.0.0.1:1101/");
    assert.equal(vsolWebui.deviceWebui({ management_ip: "127.0.0.1", protocol: "web-https" }).scheme, "https");
    assert.equal(vsolWebui.deviceWebui({ management_ip: "127.0.0.1", protocol: "web-https" }).port, 443);
    return;
  }
  const { server, port } = await new Promise((resolve) => {
    const httpsServer = https.createServer(httpsCert, (req, res) => {
      const url = new URL(req.url || "/", "https://127.0.0.1");
      const authed = String(req.headers.cookie || "").includes("session=webui-ok");
      if (req.method === "POST" && url.pathname === "/login") {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          const params = new URLSearchParams(body);
          if (params.get("username") === "admin" && params.get("password") === "oltpass") {
            res.writeHead(302, { "Set-Cookie": "session=webui-ok; Path=/; HttpOnly", Location: "/index.html" });
            res.end();
          } else {
            res.writeHead(200, { "Content-Type": "text/html" });
            res.end(LOGIN_HTML);
          }
        });
        return;
      }
      if (url.pathname === "/" || url.pathname === "/login.html" || url.pathname === "/login") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(LOGIN_HTML);
        return;
      }
      if (url.pathname === "/index.html") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(DASHBOARD_HTML);
        return;
      }
      if (!authed) {
        res.writeHead(302, { Location: "/" });
        res.end();
        return;
      }
      if (url.pathname === "/onu_opm_diag.html") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(ONU_HTML);
        return;
      }
      if (url.pathname === "/mac_table.html") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(MAC_HTML);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    httpsServer.listen(0, "127.0.0.1", () => resolve({ server: httpsServer, port: httpsServer.address().port }));
  });
  servers.push(server);
  const result = await testDevice(webuiDevice(port, { protocol: "web-https" }));
  assert.equal(result.reachable, true, "a self-signed OLT certificate must be accepted for the configured host: " + result.error);
  assert.equal(result.protocol, "web-https");
  assert.equal(result.onuCount, 4);
  assert.equal(result.protocolVerification, "needs_verification");
});

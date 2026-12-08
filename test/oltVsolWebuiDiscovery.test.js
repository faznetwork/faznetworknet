"use strict";
// Live login-flow inspection + frameset discovery (PR #315/#316 follow-up).
//
// The live OLT login page at https://103.54.37.182:1101/ cannot be
// fetched from here at all (VM curl HTTP 000, cloud browser
// ERR_CONNECTION_REFUSED — the forward is reachable only from certain
// networks, while Render can reach it). So instead of inspecting the
// page directly, the adapter now EXTRACTS the live login flow into its
// own diagnostics, and DISCOVERS the ONU / OPM / MAC pages from the
// authenticated frameset / menu instead of relying only on hardcoded
// candidates:
//
//  - describeLoginForm / describeLoginPage: the "structure not
//    recognised" diagnostic now names the form action, input field
//    names, <script> srcs and inline-JS hints (md5(, btoa(, challenge)
//    that suggest client-side password encoding.
//  - detectCaptcha: a CAPTCHA / verification-code challenge on the
//    login page throws a clear "CAPTCHA is enabled on the OLT Web UI"
//    error instead of a misleading credentials error.
//  - discoverWebuiPages: after login, the frameset's menu frame links
//    are classified (ONU List / Optical Power / MAC Table) and the
//    discovered URLs are tried FIRST; hardcoded candidates remain the
//    fallback.
//
// Mocks below use local HTTP servers only. No live DB, no live OLT, no
// live network beyond 127.0.0.1.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const {
  loginWebui,
  parseLoginForm,
  describeLoginForm,
  describeLoginPage,
  detectCaptcha
} = require("../services/olt/transports/webui");
const vsolWebui = require("../services/olt/vsolWebui");
const { pollDevice, testDevice } = require("../services/olt");

const DISCOVERY_LOGIN_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<h1>VSOL EPON OLT</h1>
<form action="/action/main.html" method="post">
<input type="hidden" name="challengeToken" value="abc123">
<label>User <input type="text" name="user" value=""></label>
<label>Pass <input type="password" name="pass" value=""></label>
<input type="submit" value="Login">
</form></body></html>`;

const BOAFORM_LOGIN_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<h1>VSOL EPON OLT</h1>
<form action="/boaform/admin/formLogin" method="post">
<input type="hidden" name="token" value="boa-token-1">
<label>User <input type="text" name="user" value=""></label>
<label>Pass <input type="password" name="pass" value=""></label>
<input type="submit" value="Login">
</form></body></html>`;

const CAPTCHA_LOGIN_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<h1>VSOL EPON OLT</h1>
<form action="/action/main.html" method="post">
<input type="hidden" name="token" value="cap-token-9">
<label>Username <input type="text" name="username" value=""></label>
<label>Password <input type="password" name="password" value=""></label>
<label>Verification code <input type="text" name="verifycode" value=""></label>
<img src="/action/captcha.jpg" alt="captcha">
<input type="submit" value="Login">
</form></body></html>`;

const SCRIPT_PAGE_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title><script src="/action/md5.js"></script></head><body>
<h1>VSOL EPON OLT</h1><p>Welcome. Please use the login page.</p>
<script>function doLogin(){ var h = md5(document.getElementById('pwd').value); }</script>
</body></html>`;

const NO_FORM_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title></head><body>
<h1>VSOL EPON OLT</h1><p>Welcome. This firmware build serves no login form here.</p>
</body></html>`;

const FRAMESET_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title></head>
<frameset rows="60,*"><frame src="/action/top.html" name="topFrame">
<frameset cols="180,*"><frame src="/action/menu.html" name="menuFrame">
<frame src="/action/status.html" name="mainFrame"></frameset></frameset></html>`;

const MENU_HTML = `<!DOCTYPE html><html><head><title>Menu</title></head><body>
<a href="/action/status.html">Status</a>
<a href="/action/onu_list.html">ONU List</a>
<a href="/action/opm_diag.html">Optical Power</a>
<a href="/action/mac_table.html">MAC Table</a>
</body></html>`;

const EMPTY_MENU_HTML = `<!DOCTYPE html><html><head><title>Menu</title></head><body>
<a href="/action/status.html">Status</a>
</body></html>`;

const ACTION_ONU_HTML = `<!DOCTYPE html><html><head><title>OPM Diag</title></head><body>
<h1>ONU OPM Diag</h1>
<table>
<tr><th>ONU ID</th><th>MAC Address</th><th>TX Power</th><th>RX Power (dBm)</th><th>Status</th></tr>
<tr><td>EPON0/1:2</td><td>aa:bb:cc:dd:ee:02</td><td>2.10 dBm</td><td>-20.50 dBm</td><td>Online</td></tr>
<tr><td>EPON0/1:3</td><td>aa:bb:cc:dd:ee:03</td><td>1.80 dBm</td><td></td><td>Offline</td></tr>
</table></body></html>`;

const ACTION_MAC_HTML = `<!DOCTYPE html><html><head><title>MAC Table</title></head><body>
<h1>Learned MAC Table</h1>
<table>
<tr><th>ONU ID</th><th>Learned MAC</th></tr>
<tr><td>EPON0/1:2</td><td>11:22:33:44:55:66</td></tr>
</table></body></html>`;

function createDiscoveryMockServer(mode) {
  const requests = [];
  let loggedIn = false; // IP-bound session: no cookie, flag on the server.
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    requests.push(req.method + " " + url.pathname);
    const send = (status, headers, body) => {
      res.writeHead(status, headers);
      res.end(body);
    };
    const html = (status, body, extraHeaders = {}) =>
      send(status, { "Content-Type": "text/html", ...extraHeaders }, body);

    const loginHtml = mode === "boaform" ? BOAFORM_LOGIN_HTML
      : mode === "captcha" ? CAPTCHA_LOGIN_HTML
      : DISCOVERY_LOGIN_HTML;
    const submitPath = mode === "boaform" ? "/boaform/admin/formLogin" : "/action/main.html";

    if (req.method === "POST" && url.pathname === submitPath) {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        if (params.get("user") === "admin" && params.get("pass") === "oltpass") {
          loggedIn = true;
          // Cookie-less frameset login, as on the live firmware.
          html(200, FRAMESET_HTML);
        } else {
          html(200, loginHtml);
        }
      });
      return;
    }
    if (req.method !== "GET") {
      send(405, {}, "");
      return;
    }
    if (url.pathname === "/action/main.html") {
      if (mode === "script-page") {
        html(200, SCRIPT_PAGE_HTML);
        return;
      }
      html(200, loggedIn ? FRAMESET_HTML : loginHtml);
      return;
    }
    if (url.pathname === "/action/login.html" || url.pathname === "/action/index.html" || url.pathname === "/" || url.pathname === "/login.html" || url.pathname === "/login" || url.pathname === "/index.html") {
      html(200, mode === "script-page" ? SCRIPT_PAGE_HTML : NO_FORM_HTML);
      return;
    }
    if (!loggedIn) {
      send(302, { Location: "/action/main.html" }, "");
      return;
    }
    if (url.pathname === "/action/menu.html") {
      html(200, mode === "discovery" ? MENU_HTML : EMPTY_MENU_HTML);
      return;
    }
    if (mode === "discovery" && url.pathname === "/action/onu_opm_diag.html") {
      // The hardcoded ONU candidate does NOT exist here — only the
      // discovered /action/onu_list.html serves the table.
      send(404, { "Content-Type": "text/plain" }, "Not found: " + url.pathname);
      return;
    }
    if (url.pathname === "/action/onu_list.html" || url.pathname === "/action/onu_opm_diag.html" || url.pathname === "/onu_opm_diag.html") {
      html(200, ACTION_ONU_HTML);
      return;
    }
    if (url.pathname === "/action/mac_table.html" || url.pathname === "/mac_table.html") {
      html(200, ACTION_MAC_HTML);
      return;
    }
    send(404, { "Content-Type": "text/plain" }, "Not found: " + url.pathname);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, requests }));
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
async function startMock(mode) {
  const entry = await createDiscoveryMockServer(mode);
  servers.push(entry.server);
  return entry;
}
test.after(() => {
  for (const server of servers) {
    try { server.close(); } catch (_) { /* already closed */ }
  }
});

test("helpers: describeLoginForm names action + field names, never values; detectCaptcha; classifyDiscoveredPage", () => {
  const form = parseLoginForm(DISCOVERY_LOGIN_HTML);
  assert.ok(form, "the discovery login form must parse");
  const described = describeLoginForm(form);
  assert.match(described, /action="\/action\/main\.html"/);
  assert.match(described, /user\(text\)/);
  assert.match(described, /pass\(password\)/);
  assert.match(described, /challengeToken\(hidden\)/);
  assert.doesNotMatch(described, /abc123/, "field VALUES (tokens) must never appear in a diagnostic");

  assert.equal(detectCaptcha(DISCOVERY_LOGIN_HTML), null, "a plain login form has no CAPTCHA");
  assert.match(detectCaptcha(CAPTCHA_LOGIN_HTML), /verifycode/i, "a verifycode field must be detected as CAPTCHA");
  assert.equal(detectCaptcha(NO_FORM_HTML), null);

  const pageDescription = describeLoginPage(SCRIPT_PAGE_HTML);
  assert.match(pageDescription, /page title: "VSOL OLT"/);
  assert.match(pageDescription, /no <form> at all/);
  assert.match(pageDescription, /\/action\/md5\.js/, "the diagnostic must name the login page's <script> src");
  assert.match(pageDescription, /md5\(/, "the diagnostic must flag inline md5( password handling");

  assert.equal(vsolWebui.classifyDiscoveredPage("/action/onu_list.html", "ONU List"), "onu");
  assert.equal(vsolWebui.classifyDiscoveredPage("/action/opm_diag.html", "ONU OPM Diag"), "opm", "OPM wins over ONU for an OPM Diag link");
  assert.equal(vsolWebui.classifyDiscoveredPage("/action/mac_table.html", "MAC Table"), "mac");
  assert.equal(vsolWebui.classifyDiscoveredPage("/action/status.html", "Status"), null);
  assert.deepEqual(vsolWebui.extractFrameSrcs(FRAMESET_HTML), ["/action/top.html", "/action/menu.html", "/action/status.html"]);
});

test("(a) frameset discovery: ONU/OPM/MAC URLs come from the menu links, tried before hardcoded candidates", async () => {
  const { port, requests } = await startMock("discovery");
  const result = await pollDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.protocol, "web-http");
  assert.equal(result.onuCount, 2, "the ONU table must be read from the DISCOVERED /action/onu_list.html, not the 404 hardcoded candidate");
  assert.deepEqual(result.discoveredPages, {
    onu: "/action/onu_list.html",
    opm: "/action/opm_diag.html",
    mac: "/action/mac_table.html"
  });
  const byId = new Map(result.readings.map((r) => [r.onuId, r]));
  assert.equal(byId.get("EPON0/1:2").raw.pagePath, "/action/onu_list.html");
  assert.equal(byId.get("EPON0/1:2").rxPowerDbm, -20.5);
  assert.deepEqual(byId.get("EPON0/1:2").raw.clientMacs, ["11:22:33:44:55:66"]);
  assert.ok(requests.includes("GET /action/menu.html"), "discovery must fetch the menu frame");
  assert.ok(!requests.includes("GET /action/onu_opm_diag.html"), "the 404 hardcoded ONU candidate must never be tried when discovery found the page");
  const posts = requests.filter((r) => r === "POST /action/main.html");
  assert.equal(posts.length, 1, "discovery must not re-login");

  const reachable = await testDevice(webuiDevice(port));
  assert.equal(reachable.reachable, true, "Test Connection must succeed via discovered pages: " + reachable.error);
  assert.deepEqual(reachable.discoveredPages, {
    onu: "/action/onu_list.html",
    opm: "/action/opm_diag.html",
    mac: "/action/mac_table.html"
  });
});

test("(a2) discovery fallback: a menu with no ONU/OPM/MAC links falls back to hardcoded candidates", async () => {
  const { port } = await startMock("discovery-fallback");
  const result = await pollDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.onuCount, 2, "the poll must still succeed via the hardcoded /action/onu_opm_diag.html");
  assert.deepEqual(result.discoveredPages, { onu: null, opm: null, mac: null });
  const byId = new Map(result.readings.map((r) => [r.onuId, r]));
  assert.equal(byId.get("EPON0/1:2").raw.pagePath, "/action/onu_opm_diag.html");
});

test("(b) CAPTCHA: a verification-code field on the login page throws a clear CAPTCHA diagnostic, not a credentials error", async () => {
  const { port } = await startMock("captcha");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  await assert.rejects(
    loginWebui({ ...base, username: "admin", password: "oltpass" }),
    (error) => {
      assert.match(error.message, /CAPTCHA is enabled on the OLT Web UI/i);
      assert.match(error.message, /verifycode/i);
      assert.notEqual(error.authOk, false, "a CAPTCHA is not a wrong-password failure");
      return true;
    }
  );
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, false);
  assert.match(result.error, /CAPTCHA is enabled on the OLT Web UI/i);
});

test("(c) exact live form in the diagnostic: wrong password names the form action + field names", async () => {
  const { port } = await startMock("discovery");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  await assert.rejects(
    loginWebui({ ...base, username: "admin", password: "wrongpass" }),
    (error) => {
      assert.equal(error.authOk, false);
      assert.match(error.message, /login form again/i);
      assert.match(error.message, /action="\/action\/main\.html"/, "the diagnostic must name the live form's action");
      assert.match(error.message, /user\(text\)/);
      assert.match(error.message, /pass\(password\)/);
      assert.match(error.message, /challengeToken\(hidden\)/, "the diagnostic must name the live form's hidden fields");
      assert.doesNotMatch(error.message, /abc123/, "field values must never leak into a diagnostic");
      return true;
    }
  );
});

test("(d) /boaform action: a form posting to /boaform/admin/formLogin is honoured as-is", async () => {
  const { port } = await startMock("boaform");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  const ok = await loginWebui({ ...base, username: "admin", password: "oltpass" });
  assert.equal(ok.loginPath, "/boaform/admin/formLogin", "the parsed form action wins over any assumed path");
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, true, "Test Connection must succeed via the /boaform login: " + result.error);
  assert.equal(result.onuCount, 2);
});

test("(e) script inspection: a no-form login page's diagnostic names its <script> src and md5( hint", async () => {
  const { port } = await startMock("script-page");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  await assert.rejects(
    loginWebui({ ...base, username: "admin", password: "oltpass" }),
    (error) => {
      assert.match(error.message, /login page structure not recognised/i);
      assert.match(error.message, /\/action\/md5\.js/);
      assert.match(error.message, /md5\(/);
      assert.doesNotMatch(error.message, /CAPTCHA\/verification: YES/, "a script hint is not a CAPTCHA");
      assert.match(error.message, /CAPTCHA\/verification: none detected/, "the diagnostic must state explicitly that no CAPTCHA was detected");
      return true;
    }
  );
});

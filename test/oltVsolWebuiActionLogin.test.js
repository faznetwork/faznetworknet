"use strict";
// VSOL Web UI served under /action/ (live firmware V1.0.2R): the login
// page is /action/main.html — it serves the login form when
// unauthenticated and the management interface at the SAME URL once
// logged in. These tests mock that shape with local HTTP servers and
// prove the adapter finds it. No live DB, no live OLT, no live network
// beyond 127.0.0.1.
//
// Modes of the mock below:
//  - 'same-url':          login form at GET /action/main.html; POST to the
//                          same URL with correct credentials returns 200
//                          + session cookie + dashboard at the same URL.
//  - 'relative-redirect': same, but the POST answers 302 with a RELATIVE
//                          Location: main.html, which must resolve to
//                          /action/main.html (not /main.html).
//  - 'no-form':           every login path returns 200 with no form —
//                          the diagnostic must name the /action/ paths.
//  - 'root-fallback':     /action/* paths serve no form; the login form
//                          lives at /login.html — the legacy root login
//                          must still work.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { loginWebui, fetchWebuiPage, DEFAULT_LOGIN_PATHS } = require("../services/olt/transports/webui");
const vsolWebui = require("../services/olt/vsolWebui");
const { pollDevice, testDevice } = require("../services/olt");

const ACTION_LOGIN_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<h1>VSOL EPON OLT</h1>
<form action="/action/main.html" method="post">
<input type="hidden" name="csrf_token" value="action-csrf-456">
<label>Username <input type="text" name="username" value=""></label>
<label>Password <input type="password" name="password" value=""></label>
<input type="submit" value="Login">
</form></body></html>`;

const ROOT_LOGIN_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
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

function createActionMockServer(mode) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    requests.push(req.method + " " + url.pathname);
    const authed = String(req.headers.cookie || "").includes("session=webui-ok");
    const send = (status, headers, body) => {
      res.writeHead(status, headers);
      res.end(body);
    };
    const html = (status, body, extraHeaders = {}) =>
      send(status, { "Content-Type": "text/html", ...extraHeaders }, body);

    if (req.method === "POST" && url.pathname === "/action/main.html" && (mode === "same-url" || mode === "relative-redirect")) {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        if (params.get("username") === "admin" && params.get("password") === "oltpass") {
          if (mode === "relative-redirect") {
            send(302, { "Set-Cookie": "session=webui-ok; Path=/; HttpOnly", Location: "main.html" }, "");
          } else {
            html(200, DASHBOARD_HTML, { "Set-Cookie": "session=webui-ok; Path=/; HttpOnly" });
          }
        } else {
          html(200, ACTION_LOGIN_HTML);
        }
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/login" && mode === "root-fallback") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        if (params.get("username") === "admin" && params.get("password") === "oltpass") {
          send(302, { "Set-Cookie": "session=webui-ok; Path=/; HttpOnly", Location: "/index.html" }, "");
        } else {
          html(200, ROOT_LOGIN_HTML);
        }
      });
      return;
    }
    if (req.method !== "GET") {
      send(405, {}, "");
      return;
    }
    // TRAP: /main.html (the wrong target if a relative redirect loses
    // the /action/ base) serves a login form — a login that lands here
    // must fail the "still shows a login form" check, never succeed.
    if (url.pathname === "/main.html") {
      html(200, ACTION_LOGIN_HTML);
      return;
    }
    if (url.pathname === "/action/main.html") {
      if (mode === "same-url" || mode === "relative-redirect") {
        html(200, authed ? DASHBOARD_HTML : ACTION_LOGIN_HTML);
      } else {
        html(200, NO_FORM_HTML);
      }
      return;
    }
    if (url.pathname === "/action/login.html" || url.pathname === "/action/index.html") {
      html(200, NO_FORM_HTML);
      return;
    }
    if (mode === "root-fallback" && (url.pathname === "/login.html" || url.pathname === "/login")) {
      html(200, ROOT_LOGIN_HTML);
      return;
    }
    if (mode === "root-fallback" && url.pathname === "/index.html") {
      html(200, authed ? DASHBOARD_HTML : NO_FORM_HTML);
      return;
    }
    if (url.pathname === "/" || url.pathname === "/login.html" || url.pathname === "/login" || url.pathname === "/index.html") {
      html(200, NO_FORM_HTML);
      return;
    }
    if (!authed) {
      send(302, { Location: "/action/main.html" }, "");
      return;
    }
    if (mode === "root-fallback" && (url.pathname === "/action/onu_opm_diag.html" || url.pathname === "/action/mac_table.html")) {
      // Root-fallback mode: the /action/ data pages do not exist here,
      // so the adapter must fall through to the root candidates.
      send(404, { "Content-Type": "text/plain" }, "Not found: " + url.pathname);
      return;
    }
    if (url.pathname === "/action/onu_opm_diag.html" || url.pathname === "/onu_opm_diag.html") {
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
  const entry = await createActionMockServer(mode);
  servers.push(entry.server);
  return entry;
}
test.after(() => {
  for (const server of servers) {
    try { server.close(); } catch (_) { /* already closed */ }
  }
});

test("single source of truth: LOGIN_PATHS is the transport's DEFAULT_LOGIN_PATHS, /action/login.html first", () => {
  assert.equal(vsolWebui.LOGIN_PATHS, DEFAULT_LOGIN_PATHS, "adapter must import the transport list, not keep a copy");
  assert.equal(DEFAULT_LOGIN_PATHS[0], "/action/login.html", "/action/login.html must be tried FIRST (user: they log in there on the live OLT)");
  assert.deepEqual([...DEFAULT_LOGIN_PATHS], [
    "/action/login.html",
    "/login.html",
    "/",
    "/action/main.html",
    "/action/index.html",
    "/login",
    "/index.html"
  ]);
  assert.equal(vsolWebui.ONU_PAGE_PATHS[0], "/action/onu_opm_diag.html");
  assert.ok(vsolWebui.ONU_PAGE_PATHS.includes("/action/onu_list.html"));
  assert.ok(vsolWebui.ONU_PAGE_PATHS.includes("/onu_opm_diag.html"), "root ONU candidates are kept as fallbacks");
  assert.equal(vsolWebui.MAC_PAGE_PATHS[0], "/action/mac_table.html");
  assert.ok(vsolWebui.MAC_PAGE_PATHS.includes("/mac_table.html"), "root MAC candidates are kept as fallbacks");
});

test("(a1) same-URL login at /action/main.html: POST returns 200 + cookie + dashboard at the same URL", async () => {
  const { port, requests } = await startMock("same-url");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  const ok = await loginWebui({ ...base, username: "admin", password: "oltpass" });
  assert.match(ok.cookie, /session=webui-ok/, "a session cookie must be issued");
  assert.equal(ok.loginPath, "/action/main.html");
  assert.ok(requests.includes("GET /action/main.html"), "the confirmed login page must be requested");
  assert.ok(!requests.includes("GET /main.html"), "no request must ever go to the bare /main.html");

  const result = await testDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.reachable, true, "Test Connection must succeed against /action/main.html: " + result.error);
  assert.equal(result.protocol, "web-http");
  assert.equal(result.authOk, true);
  assert.equal(result.onuCount, 2, "the ONU table under /action/ must be read with the session cookie");
});

test("(a2) relative-redirect login at /action/main.html: POST 302 Location: main.html resolves to /action/main.html", async () => {
  const { port, requests } = await startMock("relative-redirect");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  const ok = await loginWebui({ ...base, username: "admin", password: "oltpass" });
  assert.match(ok.cookie, /session=webui-ok/);
  assert.equal(ok.loginPath, "/action/main.html");
  // The redirect target must be /action/main.html: the mock serves a
  // login form at the wrong target /main.html, so landing there would
  // have failed the login — and the request log proves it directly.
  assert.ok(requests.includes("GET /action/main.html"));
  assert.ok(!requests.includes("GET /main.html"), "a relative Location: main.html must NOT resolve to /main.html");

  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, true, "Test Connection must succeed after the relative redirect: " + result.error);
  assert.equal(result.onuCount, 2);
});

test("(a3) fetchWebuiPage resolves a relative redirect against the requesting URL's directory", async () => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/action/protected.html") {
      res.writeHead(302, { Location: "main.html" });
      res.end();
      return;
    }
    if (url.pathname === "/action/main.html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(DASHBOARD_HTML);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found: " + url.pathname);
  });
  const { port } = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port }));
  });
  servers.push(server);
  const page = await fetchWebuiPage({ scheme: "http", host: "127.0.0.1", port, path: "/action/protected.html", timeoutMs: 5000, rejectUnauthorized: false });
  assert.equal(page.status, 200, "the relative redirect must land on /action/main.html, not 404 on /main.html");
  assert.match(page.body, /System uptime/);
});

test("(b) diagnostic names the /action/ login paths when every path returns 200 with no form", async () => {
  const { port } = await startMock("no-form");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  await assert.rejects(
    loginWebui({ ...base, username: "admin", password: "oltpass" }),
    (error) => {
      assert.match(error.message, /login page structure not recognised/i);
      assert.match(error.message, /\/action\/main\.html/, "diagnostic must name /action/main.html");
      assert.match(error.message, /\/action\/login\.html/);
      assert.match(error.message, /\/action\/index\.html/);
      assert.ok(
        error.message.indexOf("/login.html (HTTP 200") < error.message.indexOf("/action/main.html (HTTP 200"),
        "/login.html must be listed before /action/main.html"
      );
      return true;
    }
  );
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, false);
  assert.equal(result.authOk, null, "an unrecognised page is not an auth failure");
  assert.match(result.error, /\/action\/main\.html/);
});

test("(c) ONU sync via an /action/ OPM page: readings with ONU ID, MAC, status, RX dBm — empty RX stays null", async () => {
  const { port } = await startMock("same-url");
  const result = await pollDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.protocol, "web-http");
  assert.equal(result.onuCount, 2);
  assert.equal(result.ponPortsDetected, 1);
  const byId = new Map(result.readings.map((r) => [r.onuId, r]));

  const first = byId.get("EPON0/1:2");
  assert.equal(first.onuMac, "aa:bb:cc:dd:ee:02");
  assert.equal(first.ponPort, "EPON0/1");
  assert.equal(first.status, "online");
  assert.equal(first.rxPowerDbm, -20.5);
  assert.equal(first.txPowerDbm, 2.1);
  assert.equal(first.raw.pagePath, "/action/onu_opm_diag.html");
  assert.deepEqual(first.raw.clientMacs, ["11:22:33:44:55:66"], "the session cookie must be carried to the /action/ MAC page");

  const offline = byId.get("EPON0/1:3");
  assert.equal(offline.status, "offline");
  assert.equal(offline.rxPowerDbm, null, "an empty RX cell must be null, never invented");
});

test("(d) regression: legacy root-path login (/login.html) still works when /action/* serves no form", async () => {
  const { port } = await startMock("root-fallback");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  const ok = await loginWebui({ ...base, username: "admin", password: "oltpass" });
  assert.match(ok.cookie, /session=webui-ok/);
  assert.equal(ok.loginPath, "/login", "the root fallback login must still be reached after the /action/ paths yield no form");

  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, true, "Test Connection must succeed via the root fallback: " + result.error);
  assert.equal(result.protocol, "web-http");
  assert.equal(result.onuCount, 2, "the root ONU page must still be found after the /action/ candidates 404");
});

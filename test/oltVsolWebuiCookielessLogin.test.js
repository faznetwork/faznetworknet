"use strict";
// Cookie-less VSOL Web UI login (live firmware V1.0.2R, PR #315 follow-up).
//
// Live diagnostic after PR #315 deployed:
//   "Web UI login rejected the credentials at
//    https://103.54.37.182:1101/action/main.html (HTTP 200 at
//    /action/main.html, no session cookie was issued)."
// That error fired BEFORE the post-login page was ever inspected: the
// adapter demanded a Set-Cookie header. Many VSOL EPON firmwares run
// IP-bound sessions (or URL/frame tokens) and never issue a cookie —
// the authenticated frameset/dashboard HTML IS the success signal.
// The discriminator is now the post-login page itself:
//   - login form returned again  -> bad credentials (authOk: false)
//   - frameset/dashboard, no form -> login succeeded, cookie or not
//
// The mock models an IP-bound session with a server-side `loggedIn`
// flag: after a successful POST, data pages are served to later
// requests WITHOUT any Cookie header. No live DB, no live OLT, no live
// network beyond 127.0.0.1.
//
// Modes:
//  - 'cookieless-frameset': POST with correct creds -> 200 + frameset
//                          dashboard, NO Set-Cookie. Wrong creds ->
//                          200 + the login form again, no cookie.
//  - 'cookie-frameset':    same, but the POST also issues a session
//                          cookie (regression: cookie logins still work).
//  - 'onu-title':           login is cookie-less; the first ONU page
//                          returns 200 with a <title>System Login</title>
//                          page and no table — the poll diagnostic must
//                          name that title.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { loginWebui } = require("../services/olt/transports/webui");
const { pollDevice, testDevice } = require("../services/olt");

const ACTION_LOGIN_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<h1>VSOL EPON OLT</h1>
<form action="/action/main.html" method="post">
<input type="hidden" name="csrf_token" value="action-csrf-456">
<label>Username <input type="text" name="username" value=""></label>
<label>Password <input type="password" name="password" value=""></label>
<input type="submit" value="Login">
</form></body></html>`;

const NO_FORM_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title></head><body>
<h1>VSOL EPON OLT</h1><p>Welcome. This firmware build serves no login form here.</p>
</body></html>`;

const FRAMESET_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title></head>
<frameset rows="60,*"><frame src="/action/top.html" name="topFrame">
<frameset cols="180,*"><frame src="/action/menu.html" name="menuFrame">
<frame src="/action/status.html" name="mainFrame"></frameset></frameset></html>`;

const TITLE_PAGE_HTML = `<!DOCTYPE html><html><head><title>System Login</title></head><body>
<h1>Please log in</h1><p>Your session has expired. Return to the login page.</p>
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

function createCookielessMockServer(mode) {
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

    if (req.method === "POST" && url.pathname === "/action/main.html") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        if (params.get("username") === "admin" && params.get("password") === "oltpass") {
          loggedIn = true;
          if (mode === "cookie-frameset") {
            html(200, FRAMESET_HTML, { "Set-Cookie": "session=webui-ok; Path=/; HttpOnly" });
          } else {
            // Cookie-less: 200 + authenticated frameset, NO Set-Cookie.
            html(200, FRAMESET_HTML);
          }
        } else {
          // Bad credentials: the login form again, no cookie.
          html(200, ACTION_LOGIN_HTML);
        }
      });
      return;
    }
    if (req.method !== "GET") {
      send(405, {}, "");
      return;
    }
    if (url.pathname === "/action/main.html") {
      html(200, loggedIn ? FRAMESET_HTML : ACTION_LOGIN_HTML);
      return;
    }
    if (url.pathname === "/action/login.html" || url.pathname === "/action/index.html" || url.pathname === "/" || url.pathname === "/login.html" || url.pathname === "/login" || url.pathname === "/index.html") {
      html(200, NO_FORM_HTML);
      return;
    }
    if (!loggedIn) {
      // Not logged in (IP-bound session not established): back to login.
      send(302, { Location: "/action/main.html" }, "");
      return;
    }
    if (mode === "onu-title" && [
      "/action/onu_opm_diag.html", "/action/opm_diag.html", "/action/opm.html",
      "/action/onu.html", "/action/pon_onu.html", "/action/onu_list.html",
      "/onu_opm_diag.html", "/opm_diag.html", "/opm.html", "/onu.html",
      "/pon_onu.html", "/status/onu.html"
    ].includes(url.pathname)) {
      // Every ONU candidate returns the same unexpected page, so the
      // poll cannot succeed via a root fallback either.
      html(200, TITLE_PAGE_HTML);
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
  const entry = await createCookielessMockServer(mode);
  servers.push(entry.server);
  return entry;
}
test.after(() => {
  for (const server of servers) {
    try { server.close(); } catch (_) { /* already closed */ }
  }
});

test("(a) cookie-less frameset login succeeds: POST 200 + dashboard, NO Set-Cookie — no cookie required", async () => {
  const { port, requests } = await startMock("cookieless-frameset");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  const ok = await loginWebui({ ...base, username: "admin", password: "oltpass" });
  assert.equal(ok.cookie, "", "no cookie is issued by an IP-bound VSOL session");
  assert.equal(ok.cookieIssued, false);
  assert.equal(ok.loginPath, "/action/main.html");

  const result = await pollDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.protocol, "web-http");
  assert.equal(result.onuCount, 2, "the ONU table must be read with NO cookie header after a cookie-less login");
  const byId = new Map(result.readings.map((r) => [r.onuId, r]));
  assert.equal(byId.get("EPON0/1:2").rxPowerDbm, -20.5);
  assert.deepEqual(byId.get("EPON0/1:2").raw.clientMacs, ["11:22:33:44:55:66"]);
  assert.equal(byId.get("EPON0/1:3").rxPowerDbm, null, "an empty RX cell must be null, never invented");

  const again = await loginWebui({ ...base, username: "admin", password: "oltpass" });
  assert.equal(again.alreadyLoggedIn, true, "a second login while the IP-bound session is alive must reuse it, not POST again");
  assert.equal(again.cookieIssued, false);

  // One POST in total: the direct loginWebui above. The poll's login
  // found the already-authenticated frameset (IP-bound session still
  // alive) and did NOT POST again, and getMacTable reused the poll's
  // session instead of logging in a third time.
  const posts = requests.filter((r) => r === "POST /action/main.html");
  assert.equal(posts.length, 1, "expected exactly 1 login POST (direct only), got: " + posts.join(", "));
});

test("(a2) cookie-less login: Test Connection reports reachable", async () => {
  const { port } = await startMock("cookieless-frameset");
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.reachable, true, "Test Connection must succeed without a cookie: " + result.error);
  assert.equal(result.protocol, "web-http");
  assert.equal(result.authOk, true);
  assert.equal(result.onuCount, 2);
});

test("(b) bad credentials: the login form is returned again (no cookie) — rejected, authOk false", async () => {
  const { port } = await startMock("cookieless-frameset");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  await assert.rejects(
    loginWebui({ ...base, username: "admin", password: "wrongpass" }),
    (error) => {
      assert.equal(error.authOk, false, "a re-prompted login form is an auth failure, not a page-structure failure");
      assert.match(error.message, /login form again/i, "the diagnostic must say the form came back");
      assert.match(error.message, /no session cookie/i);
      return true;
    }
  );
  const result = await testDevice(webuiDevice(port, { management_password: "wrongpass", managementPassword: "wrongpass" }));
  assert.equal(result.reachable, false);
  assert.equal(result.authOk, false);
  assert.match(result.error, /login form again/i);
});

test("(c) regression: cookie login still succeeds (cookieIssued true)", async () => {
  const { port } = await startMock("cookie-frameset");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  const ok = await loginWebui({ ...base, username: "admin", password: "oltpass" });
  assert.match(ok.cookie, /session=webui-ok/);
  assert.equal(ok.cookieIssued, true);
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, true, "Test Connection must still succeed with a cookie: " + result.error);
  assert.equal(result.onuCount, 2);
});

test("(d) title diagnostic: an ONU page returning 200 with an unexpected page names its <title>", async () => {
  const { port } = await startMock("onu-title");
  await assert.rejects(
    pollDevice(webuiDevice(port)),
    (error) => {
      assert.match(error.message, /OPM Diag page structure not recognised/i);
      assert.match(error.message, /\/action\/onu_opm_diag\.html/);
      assert.match(error.message, /System Login/, "the diagnostic must include the unexpected page's <title>");
      return true;
    }
  );
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, false);
  assert.match(result.error, /System Login/);
});

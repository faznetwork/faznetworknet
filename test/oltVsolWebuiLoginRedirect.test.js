"use strict";
// Login-redirect fix (live fact, user 2026-12-08): login is NOT
// succeeding — every protected page on the live OLT returns
// `window.top.location.href="login.html";` when the session is not
// authenticated. The old flow treated "no password form in the
// post-login page" as success, so a bare bounce page counted as a
// login and the poll then failed with the misleading "no ONU table
// found". This PR:
//  - fetches GET /action/login.html FIRST during login() (the user
//    logs in there on the live OLT; /login.html is kept as a
//    candidate) and parses the exact <form> (action, method,
//    input/select fields, hidden values) from the login page instead
//    of assuming /action/main.html; the login POST goes to that exact
//    action with the cookies from the login-page GET;
//  - detects the login-redirect script on the login page, after the
//    POST, and on every subsequent page fetch as "Not authenticated /
//    login rejected" — never a valid page, never a success;
//  - when login still returns to login.html, the diagnostic names the
//    exact form action, input field names, whether a CAPTCHA /
//    verification field was detected, and the <script> function names
//    found in the login page (never passwords or values).
//  - FOLLOW-UP (this file's (e)/(g)): when the poll itself hits the
//    bounce on a protected page, it re-fetches GET /action/login.html
//    (fallback /login.html) and appends that page's diagnostic (same
//    items, plus the sanitized <form> snippet) to the
//    "Not authenticated / login rejected" error, so Test OLT
//    Connection shows the live login flow; the re-fetch is best
//    effort and a failure leaves the auth error standing alone.
//
// Mocks below use local HTTP servers only. No live DB, no live OLT, no
// live network beyond 127.0.0.1.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { loginWebui, parseLoginForm, isLoginRedirectPage, extractScriptFunctionNames } = require("../services/olt/transports/webui");
const vsolWebui = require("../services/olt/vsolWebui");
const { pollDevice, testDevice } = require("../services/olt");

const LOGIN_FORM_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<h1>VSOL EPON OLT</h1>
<form action="/boaform/formLogin" method="post">
<input type="hidden" name="challengeToken" value="tok-123">
<label>User <input type="text" name="user" value=""></label>
<label>Pass <input type="password" name="pass" value=""></label>
<label>Type <select name="loginType"><option value="user">User</option><option value="admin" selected>Admin</option></select></label>
<input type="submit" value="Login">
</form>
<script>
function hex_md5(s) { return s; }
function doLogin() { var p = document.getElementsByName("pass")[0].value; var h = hex_md5(p); return h; }
</script></body></html>`;

const DECOY_FORM_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title></head><body>
<h1>VSOL EPON OLT</h1>
<form action="/action/main.html" method="post">
<label>User <input type="text" name="user2" value=""></label>
<label>Pass <input type="password" name="pass2" value=""></label>
<input type="submit" value="Login">
</form></body></html>`;

const REDIRECT_HTML = `<!DOCTYPE html><html><head><title>Login</title></head><body><script>window.top.location.href="login.html";</script></body></html>`;

const NO_FORM_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title></head><body>
<h1>VSOL EPON OLT</h1><p>Welcome. This firmware build serves no login form here.</p>
</body></html>`;

const FRAMESET_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title></head>
<frameset rows="60, *"><frame src="/action/top.html" name="topFrame">
<frameset cols="180,*"><frame src="/action/menu.html" name="menuFrame">
<frame src="/action/status.html" name="mainFrame"></frameset></frameset></html>`;

const MENU_HTML = `<!DOCTYPE html><html><head><title>Menu</title></head><body>
<a href="/action/status.html">Status</a>
<a href="/action/onu_list.html">ONU List</a>
<a href="/action/opm_diag.html">Optical Power</a>
<a href="/action/mac_table.html">MAC Table</a>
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

function createMockServer(mode) {
  const requests = [];
  const postBodies = [];
  let loggedIn = false; // IP-bound session: no cookie, flag on the server.
  let loginHtmlGets = 0; // "session-dead-login-gone": the login page vanishes after the first GET.
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    requests.push(req.method + " " + url.pathname);
    const send = (status, headers, body) => {
      res.writeHead(status, headers);
      res.end(body);
    };
    const html = (status, body, extraHeaders = {}) =>
      send(status, { "Content-Type": "text/html", ...extraHeaders }, body);

    if (req.method === "POST" && url.pathname === "/boaform/formLogin") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        postBodies.push(body);
        const params = new URLSearchParams(body);
        const cookie = String(req.headers.cookie || "");
        // The login POST must carry the hidden token, the <select>
        // value AND the cookie from the GET /login.html response.
        const ok = params.get("user") === "admin" && params.get("pass") === "oltpass"
          && params.get("challengeToken") === "tok-123" && params.get("loginType") === "admin"
          && cookie.includes("prelogin=abc123");
        if (ok) {
          loggedIn = true;
          html(200, FRAMESET_HTML);
        } else {
          // Live behaviour: a rejected login bounces to login.html.
          html(200, REDIRECT_HTML);
        }
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/action/main.html") {
      // Decoy form action: always answers with the decoy form again,
      // so a POST here is a loud failure, never a silent success.
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => { postBodies.push(body); html(200, DECOY_FORM_HTML); });
      return;
    }
    if (req.method !== "GET") {
      send(405, {}, "");
      return;
    }
    if (url.pathname === "/login.html") {
      if (mode === "login-html-redirect" || mode === "all-redirect") { html(200, REDIRECT_HTML); return; }
      if (mode === "session-dead-login-gone" && ++loginHtmlGets > 1) {
        send(404, { "Content-Type": "text/plain" }, "Not found: /login.html");
        return;
      }
      html(200, LOGIN_FORM_HTML, { "Set-Cookie": "prelogin=abc123; Path=/" });
      return;
    }
    if (url.pathname === "/") {
      if (mode === "all-redirect" || mode === "session-dead-discovery") { html(200, REDIRECT_HTML); return; }
      html(200, NO_FORM_HTML);
      return;
    }
    if (url.pathname === "/action/main.html") {
      if (loggedIn) {
        if (mode === "session-dead-discovery") { html(200, REDIRECT_HTML); return; }
        html(200, FRAMESET_HTML);
        return;
      }
      if (mode === "all-redirect") { html(200, REDIRECT_HTML); return; }
      if (mode === "login-html-redirect") { html(200, LOGIN_FORM_HTML, { "Set-Cookie": "prelogin=abc123; Path=/" }); return; }
      html(200, DECOY_FORM_HTML);
      return;
    }
    if (url.pathname === "/action/login.html" || url.pathname === "/action/index.html" || url.pathname === "/login" || url.pathname === "/index.html") {
      if (mode === "all-redirect" || mode === "session-dead-discovery") { html(200, REDIRECT_HTML); return; }
      // "session-dead": the re-fetch target serves the real login form.
      if (mode === "session-dead" && url.pathname === "/action/login.html") { html(200, LOGIN_FORM_HTML, { "Set-Cookie": "prelogin=abc123; Path=/" }); return; }
      // "session-dead-login-gone": the login page vanishes entirely.
      if (mode === "session-dead-login-gone" && url.pathname === "/action/login.html") { send(404, { "Content-Type": "text/plain" }, "Not found: /action/login.html"); return; }
      html(200, NO_FORM_HTML);
      return;
    }
    if (!loggedIn) {
      send(302, { Location: "/login.html" }, "");
      return;
    }
    if (url.pathname === "/action/menu.html") {
      html(200, MENU_HTML);
      return;
    }
    if (url.pathname === "/action/onu_list.html" || url.pathname === "/action/onu_opm_diag.html" || url.pathname === "/onu_opm_diag.html") {
      if (mode === "session-dead" || mode === "session-dead-discovery" || mode === "session-dead-login-gone") { html(200, REDIRECT_HTML); return; }
      html(200, ACTION_ONU_HTML);
      return;
    }
    if (url.pathname === "/action/mac_table.html" || url.pathname === "/mac_table.html") {
      if (mode === "session-dead" || mode === "session-dead-discovery" || mode === "session-dead-login-gone") { html(200, REDIRECT_HTML); return; }
      html(200, ACTION_MAC_HTML);
      return;
    }
    send(404, { "Content-Type": "text/plain" }, "Not found: " + url.pathname);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, requests, postBodies }));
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
  const entry = await createMockServer(mode);
  servers.push(entry.server);
  return entry;
}
test.after(() => {
  for (const server of servers) {
    try { server.close(); } catch (_) { /* already closed */ }
  }
});

test("helpers: isLoginRedirectPage, script function names, <select> fields", () => {
  // The exact live string.
  assert.equal(isLoginRedirectPage(`<script>window.top.location.href="login.html";</script>`), true);
  assert.equal(isLoginRedirectPage(`<script>top.location.href = 'login.html';</script>`), true);
  assert.equal(isLoginRedirectPage(`<script>location.replace("/login.html");</script>`), true);
  assert.equal(isLoginRedirectPage(`<script>window.location = "./login.html";</script>`), true);
  // A real authenticated page can carry the same string in a Logout
  // handler — frameset / Logout / a login form all veto the redirect.
  assert.equal(
    isLoginRedirectPage(`<frameset rows="60,*"><frame src="/action/top.html"></frameset><a onclick="window.top.location.href='login.html'">Logout</a>`),
    false,
    "a frameset dashboard with a Logout handler is not a bounce page"
  );
  assert.equal(
    isLoginRedirectPage(LOGIN_FORM_HTML + `<script>window.top.location.href="login.html";</script>`),
    false,
    "a page WITH a login form is not a bounce page"
  );
  assert.equal(isLoginRedirectPage(ACTION_ONU_HTML), false, "a real ONU table page is not a bounce page");
  assert.equal(isLoginRedirectPage(""), false);
  assert.equal(isLoginRedirectPage(null), false);

  const fnNames = extractScriptFunctionNames(LOGIN_FORM_HTML);
  assert.ok(fnNames.includes("hex_md5"), "the password-hashing function must be named");
  assert.ok(fnNames.includes("doLogin"));

  const form = parseLoginForm(LOGIN_FORM_HTML);
  assert.equal(form.action, "/boaform/formLogin");
  assert.equal(form.method, "post");
  const byName = new Map(form.fields.map((f) => [f.name, f]));
  assert.equal(byName.get("challengeToken").type, "hidden");
  assert.equal(byName.get("challengeToken").value, "tok-123");
  assert.equal(byName.get("user").type, "text");
  assert.equal(byName.get("pass").type, "password");
  assert.equal(byName.get("loginType").type, "select");
  assert.equal(byName.get("loginType").value, "admin", "the selected <option> value must be submitted");
});

test("(a) login via the /login.html form when /action/login.html serves no form: POST goes to the form's exact action with the hidden token, select value and GET cookie", async () => {
  const { port, requests, postBodies } = await startMock("login-html");
  const result = await pollDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.onuCount, 2, "the poll must succeed through the /login.html form");
  assert.deepEqual(result.discoveredPages, {
    onu: "/action/onu_list.html",
    opm: "/action/opm_diag.html",
    mac: "/action/mac_table.html"
  });
  assert.ok(requests.includes("POST /boaform/formLogin"), "the login POST must go to the /login.html form's action");
  assert.ok(!requests.includes("POST /action/main.html"), "the decoy /action/main.html form must never be posted to");
  assert.ok(
    requests.indexOf("GET /action/login.html") < requests.indexOf("GET /login.html"),
    "/action/login.html must be fetched before /login.html"
  );
  assert.ok(
    requests.indexOf("GET /login.html") < requests.indexOf("GET /action/main.html"),
    "/login.html must be fetched before /action/main.html"
  );
  assert.equal(postBodies.length, 1);
  assert.match(postBodies[0], /challengeToken=tok-123/, "the hidden token must be carried as-is");
  assert.match(postBodies[0], /loginType=admin/, "the <select> value must be submitted");
  assert.match(postBodies[0], /user=admin/);
  assert.match(postBodies[0], /pass=oltpass/);
});

test("(b) wrong credentials: the OLT bounces to login.html and the diagnostic names the form, fields, CAPTCHA status and script functions", async () => {
  const { port } = await startMock("login-html");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  await assert.rejects(
    loginWebui({ ...base, username: "admin", password: "wrongpass" }),
    (error) => {
      assert.equal(error.authOk, false);
      assert.match(error.message, /Not authenticated \/ login rejected/);
      assert.match(error.message, /window\.top\.location\.href="login\.html"/);
      assert.match(error.message, /boaform\/formLogin/, "the exact form action must be named");
      assert.match(error.message, /user\(text\)/, "the input field names must be named");
      assert.match(error.message, /pass\(password\)/);
      assert.match(error.message, /loginType\(select\)/);
      assert.match(error.message, /script functions: \[hex_md5, doLogin\]/, "the login page's script functions must be named");
      assert.match(error.message, /CAPTCHA\/verification: none detected/);
      return true;
    }
  );
});

test("(c) a login-page candidate that bounces is skipped, not treated as a form or as authenticated", async () => {
  const { port, requests } = await startMock("login-html-redirect");
  const result = await pollDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.onuCount, 2, "the poll must succeed via the /action/main.html form after /login.html bounces");
  assert.ok(requests.includes("GET /login.html"), "/login.html must still be tried (after /action/login.html)");
  assert.ok(requests.includes("POST /boaform/formLogin"), "the login POST must go to the real form's action");
  assert.ok(!requests.includes("POST /action/main.html"), "the decoy action must never be posted to");
});

test("(d) every login path bounces: 'structure not recognised' names the redirect, and it is not an auth failure", async () => {
  const { port } = await startMock("all-redirect");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  await assert.rejects(
    loginWebui({ ...base, username: "admin", password: "oltpass" }),
    (error) => {
      assert.equal(error.authOk, null, "an unrecognised page is not an auth failure");
      assert.match(error.message, /login page structure not recognised/i);
      assert.match(error.message, /\/login\.html \(HTTP 200, login redirect/);
      assert.match(error.message, /window\.top\.location\.href="login\.html"/);
      return true;
    }
  );
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, false);
  assert.equal(result.authOk, null);
});

test("(e) session dies after login: the poll fails as 'Not authenticated / login rejected', never 'no ONU table found', and the error carries the GET /action/login.html diagnostic", async () => {
  const { port } = await startMock("session-dead");
  await assert.rejects(
    pollDevice(webuiDevice(port)),
    (error) => {
      assert.match(error.message, /Not authenticated \/ login rejected/);
      assert.match(error.message, /window\.top\.location\.href="login\.html"/);
      assert.doesNotMatch(error.message, /no ONU table found/, "a dead session must not be misreported as a missing table");
      // The diagnostic is parsed from GET /action/login.html directly:
      // the exact form action, input field names/types, CAPTCHA status
      // and script function names — never field values or passwords —
      // plus the actual sanitized <form> snippet from that page.
      assert.match(error.message, /Login page served \(GET \/action\/login\.html\):/);
      assert.match(error.message, /action="\/boaform\/formLogin"/, "the diagnostic must name the live form's action");
      assert.match(error.message, /challengeToken\(hidden\)/);
      assert.match(error.message, /user\(text\)/);
      assert.match(error.message, /pass\(password\)/);
      assert.match(error.message, /loginType\(select\)/);
      assert.match(error.message, /script functions: \[hex_md5, doLogin\]/);
      assert.match(error.message, /CAPTCHA\/verification: none detected/);
      assert.match(error.message, /login page snippet: form: <form action="\/boaform\/formLogin"/i, "the diagnostic must carry the actual form snippet");
      assert.match(error.message, /challengeToken" value="\[hidden\]"/, "the snippet must mask the hidden token value");
      assert.doesNotMatch(error.message, /tok-123/, "hidden field VALUES must never leak into a diagnostic");
      assert.doesNotMatch(error.message, /oltpass/, "passwords must never leak into a diagnostic");
      return true;
    }
  );
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, false);
  assert.match(result.error, /Not authenticated \/ login rejected/);
  assert.match(result.error, /Login page served \(GET \/action\/login\.html\):/, "the diagnostic must survive Test Connection's error cap");
  assert.match(result.error, /action="\/boaform\/formLogin"/);
  assert.match(result.error, /script functions: \[hex_md5, doLogin\]/);
  assert.match(result.error, /CAPTCHA\/verification: none detected/);
});

test("(g) the login-page re-fetch is best effort: when both /action/login.html and /login.html 404, the auth error still stands without the diagnostic", async () => {
  const { port } = await startMock("session-dead-login-gone");
  await assert.rejects(
    pollDevice(webuiDevice(port)),
    (error) => {
      assert.match(error.message, /Not authenticated \/ login rejected/);
      assert.doesNotMatch(error.message, /Login page served/, "a failed re-fetch must not add a half-built diagnostic");
      return true;
    }
  );
});

test("(f) frameset discovery skips redirect candidates and says so in its note", async () => {
  const { port } = await startMock("session-dead-discovery");
  const discovered = await vsolWebui.discoverWebuiPages(
    webuiDevice(port),
    { cookie: "", loginPath: "/login.html" },
    { timeoutMs: 5000 }
  );
  assert.equal(discovered.onu, null);
  assert.equal(discovered.opm, null);
  assert.equal(discovered.mac, null);
  assert.match(discovered.note, /login redirect/, "the note must name the redirect");
  assert.match(discovered.note, /not authenticated/i);
});

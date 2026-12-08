"use strict";
// /action/login.html is the login page (user correction, 2026-12-08):
// the user actually logs into the VSOL OLT there, not at /login.html
// alone. login() must target GET /action/login.html first, parse its
// <form> (action/fields, hidden tokens carried as-is), fall back to
// HTTP Basic Auth on a 401/WWW-Authenticate challenge, and — when
// login still fails — carry the actual sanitized <form> + login
// <script> snippet (values masked, no password) from
// GET /action/login.html and GET /js/mainPage.js, so there is zero
// guesswork left about what the page expects.
//
// Mocks below use local HTTP servers only. No live DB, no live OLT, no
// live network beyond 127.0.0.1.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { loginWebui, extractLoginSnippet, extractLoginJsSnippet } = require("../services/olt/transports/webui");
const { testDevice } = require("../services/olt");

const ACTION_LOGIN_FORM_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<form action="/action/loginCheck" method="post">
<input type="hidden" name="csrf_token" value="tok-abc">
<input type="text" name="username">
<input type="password" name="password">
<input type="submit" value="Login">
</form>
</body></html>`;

const NO_FORM_ACTION_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<div id="loginBox"><input type="text" id="username"><input type="password" id="password"><button onclick="doLogin()">Login</button></div>
<script src="/js/jquery-1.7.1.min.js"></script>
<script src="/js/mainPage.js"></script>
<script src="/js/misc.js"></script>
<script>
function hex_md5(s) { return s; }
function doLogin() {
  var apiKey = "DEFAULT-SECRET-999";
  var user = $("#username").val();
  var pass = hex_md5($("#password").val());
  $.ajax({ type: "POST", url: "/action/loginCheck", data: { username: user, password: pass, key: apiKey }, success: function (r) { if (r == "ok") { window.location = "/action/main.html"; } } });
}
</script>
</body></html>`;

const NO_FORM_LOGIN_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<div id="loginBox"><input type="text" id="username"><input type="password" id="password"><button onclick="doLogin()">Login</button></div>
<script src="/js/jquery-1.7.1.min.js"></script>
<script src="/js/language.js"></script>
<script src="/js/mainPage.js"></script>
<script src="/js/misc.js"></script>
</body></html>`;

const MAIN_PAGE_JS = `
function hex_md5(s) { return s; }
function doLogin() {
  var user = $("#username").val();
  var pass = hex_md5($("#password").val());
  $.ajax({
    type: "POST",
    url: "/action/loginCheck",
    data: { username: user, password: pass, lang: "en", token: "DEFAULT-SECRET-999" },
    success: function (r) { if (r == "ok") { window.location = "/action/main.html"; } }
  });
}
function loadOnu() {
  $.ajax({ type: "GET", url: "/action/getOnuList", data: { pon: 1 }, success: function (r) {} });
}
`;

const MISC_JS = `
function loadMac() {
  $.post("/action/getMacTable", { pon: 1, vlan: 100 }, function (r) {});
}
`;

const FRAMESET_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title></head>
<frameset rows="60,*"><frame src="/action/top.html" name="topFrame">
<frameset cols="180,*"><frame src="/action/menu.html" name="menuFrame">
<frame src="/action/status.html" name="mainFrame"></frameset></frameset></html>`;

const EXPECTED_BASIC = "Basic " + Buffer.from("admin:oltpass").toString("base64");

function createMockServer(mode) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    requests.push(req.method + " " + url.pathname + (req.headers.authorization ? " [auth]" : ""));
    const send = (status, headers, body) => {
      res.writeHead(status, headers);
      res.end(body);
    };
    const html = (status, body) => send(status, { "Content-Type": "text/html" }, body);
    const js = (status, body) => send(status, { "Content-Type": "application/javascript" }, body);
    if (req.method === "POST" && url.pathname === "/action/loginCheck") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        if (mode === "action-login-rejected") {
          html(200, ACTION_LOGIN_FORM_HTML);
          return;
        }
        const params = new URLSearchParams(body);
        if (params.get("username") === "admin" && params.get("password") === "oltpass" && params.get("csrf_token") === "tok-abc") {
          html(200, FRAMESET_HTML);
        } else {
          html(200, ACTION_LOGIN_FORM_HTML);
        }
      });
      return;
    }
    if (req.method !== "GET") {
      send(405, {}, "");
      return;
    }
    if (url.pathname === "/action/login.html") {
      if (mode === "basic-auth" && req.headers.authorization !== EXPECTED_BASIC) {
        send(401, { "WWW-Authenticate": 'Basic realm="VSOL OLT"', "Content-Type": "text/plain" }, "Unauthorized");
        return;
      }
      if (mode === "action-login-no-form") {
        html(200, NO_FORM_ACTION_HTML);
        return;
      }
      html(200, ACTION_LOGIN_FORM_HTML);
      return;
    }
    if (url.pathname === "/login.html") {
      html(200, NO_FORM_LOGIN_HTML);
      return;
    }
    if (url.pathname === "/js/mainPage.js") {
      js(200, MAIN_PAGE_JS);
      return;
    }
    if (url.pathname === "/js/misc.js") {
      js(200, MISC_JS);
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
  const entry = await createMockServer(mode);
  servers.push(entry.server);
  return entry;
}
test.after(() => {
  for (const server of servers) {
    try { server.close(); } catch (_) { /* already closed */ }
  }
});

test("sanitizer: values under credential-like keys and HTML value attributes are masked, names and URLs survive", () => {
  const formSnippet = extractLoginSnippet(ACTION_LOGIN_FORM_HTML);
  assert.match(formSnippet, /^form: <form action="\/action\/loginCheck" method="post">/);
  assert.match(formSnippet, /name="csrf_token" value="\[hidden\]"/);
  assert.match(formSnippet, /name="username"/);
  assert.doesNotMatch(formSnippet, /tok-abc/);
  const jsSnippet = extractLoginJsSnippet(MAIN_PAGE_JS);
  assert.match(jsSnippet, /login AJAX|doLogin|loginCheck/);
  assert.match(jsSnippet, /token: "\[hidden\]"/);
  assert.doesNotMatch(jsSnippet, /DEFAULT-SECRET-999/);
  // No login mention at all: no snippet.
  assert.equal(extractLoginJsSnippet("var x = 1;"), "");
  assert.equal(extractLoginSnippet("<html><body><p>hello</p></body></html>"), "");
});

test("(a) GET /action/login.html is tried FIRST: its form is submitted (hidden token carried) and login succeeds — /login.html is never fetched", async () => {
  const { port, requests } = await startMock("action-login-form");
  const result = await loginWebui({ scheme: "http", host: "127.0.0.1", port, username: "admin", password: "oltpass", timeoutMs: 5000, rejectUnauthorized: false });
  assert.equal(result.alreadyLoggedIn, false);
  assert.equal(result.loginPath, "/action/loginCheck");
  assert.equal(requests[0], "GET /action/login.html", "the login page must be /action/login.html, not /login.html");
  assert.ok(requests.includes("POST /action/loginCheck"), "credentials must be POSTed to the form's exact action");
  assert.ok(!requests.some((r) => r.startsWith("GET /login.html")), "/login.html must not be tried when /action/login.html logs in");
});

test("(b) 401/WWW-Authenticate on /action/login.html: one HTTP Basic Auth retry logs in", async () => {
  const { port, requests } = await startMock("basic-auth");
  const result = await loginWebui({ scheme: "http", host: "127.0.0.1", port, username: "admin", password: "oltpass", timeoutMs: 5000, rejectUnauthorized: false });
  assert.equal(result.alreadyLoggedIn, false);
  assert.equal(result.loginPath, "/action/loginCheck");
  assert.ok(requests.some((r) => r === "GET /action/login.html [auth]"), "the retry must carry an Authorization header");
  assert.ok(requests.includes("POST /action/loginCheck"));
});

test("(c) /action/login.html has no form: the structure error carries the actual sanitized snippets from the page and from /js/mainPage.js, values masked", async () => {
  const { port, requests } = await startMock("action-login-no-form");
  await assert.rejects(
    loginWebui({ scheme: "http", host: "127.0.0.1", port, username: "admin", password: "oltpass", timeoutMs: 5000, rejectUnauthorized: false }),
    (error) => {
      assert.match(error.message, /login page structure not recognised/i);
      assert.match(error.message, /\/action\/login\.html \(HTTP 200, no login form/);
      assert.match(error.message, /login page snippet: script: function hex_md5/);
      assert.match(error.message, /apiKey = "\[hidden\]"/, "the inline script's key value must be masked");
      assert.match(error.message, /login JS \(\/js\/mainPage\.js\): login AJAX: POST \/action\/loginCheck/);
      assert.match(error.message, /login script snippet \(\/js\/mainPage\.js\): script: function hex_md5/);
      assert.match(error.message, /token: "\[hidden\]"/, "the mainPage.js token value must be masked");
      assert.doesNotMatch(error.message, /DEFAULT-SECRET-999/);
      assert.doesNotMatch(error.message, /oltpass/);
      return true;
    }
  );
  assert.equal(requests[0], "GET /action/login.html");
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, false);
  assert.match(result.error, /login script snippet \(\/js\/mainPage\.js\):/, "the JS snippet must survive Test Connection's error cap");
  assert.match(result.error, /login page snippet: script:/, "the page snippet must survive Test Connection's error cap");
});

test("(d) /action/login.html form rejects the credentials: the error carries the actual sanitized <form> snippet, values masked", async () => {
  const { port } = await startMock("action-login-rejected");
  await assert.rejects(
    loginWebui({ scheme: "http", host: "127.0.0.1", port, username: "admin", password: "oltpass", timeoutMs: 5000, rejectUnauthorized: false }),
    (error) => {
      assert.equal(error.authOk, false);
      assert.match(error.message, /Login page snippet: form: <form action="\/action\/loginCheck" method="post">/);
      assert.match(error.message, /name="csrf_token" value="\[hidden\]"/);
      assert.match(error.message, /name="username"/);
      assert.match(error.message, /name="password"/);
      assert.doesNotMatch(error.message, /tok-abc/, "the hidden token value must be masked");
      assert.doesNotMatch(error.message, /oltpass/);
      return true;
    }
  );
});

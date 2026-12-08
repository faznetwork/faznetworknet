"use strict";
// AJAX-login diagnostic (live fact, user 2026-12-08): the live login
// page (/login.html) has NO <form> at all — it logs in from its own
// JS (/js/mainPage.js, jQuery $.ajax). The adapter therefore cannot
// POST a form; instead, when no form is found, it fetches the login
// page's app scripts and surfaces the login $.ajax call (URL, method,
// field names, hashing) + the other data endpoints in the diagnostic,
// so the next live Test Connection names the live login flow. Field
// VALUES are never included — only field names.
//
// Mocks below use local HTTP servers only. No live DB, no live OLT, no
// live network beyond 127.0.0.1.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { loginWebui, extractAjaxCalls, describeLoginAjax } = require("../services/olt/transports/webui");
const vsolWebui = require("../services/olt/vsolWebui");
const { pollDevice, testDevice } = require("../services/olt");

const NO_FORM_JS_LOGIN_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<div id="loginBox"><input type="text" id="username"><input type="password" id="password"><button onclick="doLogin()">Login</button></div>
<script src="/js/jquery-1.7.1.min.js"></script>
<script src="/js/jquery.i18n.properties-1.0.9.js"></script>
<script src="/js/language.js"></script>
<script src="/js/mainPage.js"></script>
<script src="/js/misc.js"></script>
</body></html>`;

const NO_FORM_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT</title></head><body>
<h1>VSOL EPON OLT</h1><p>Welcome. This firmware build serves no login form here.</p>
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
$.post("/action/getOpm", { onu: "EPON0/1:2" }, function (r) {});
`;

const MISC_JS = `
function loadMac() {
  $.post("/action/getMacTable", { pon: 1, vlan: 100 }, function (r) {});
}
`;

const LANGUAGE_JS = `var LANG = { login: "Login", logout: "Logout" };`;

const REDIRECT_HTML = `<!DOCTYPE html><html><head><title>Login</title></head><body><script>window.top.location.href="login.html";</script></body></html>`;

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

function createMockServer(mode) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    requests.push(req.method + " " + url.pathname);
    const send = (status, headers, body) => {
      res.writeHead(status, headers);
      res.end(body);
    };
    const html = (status, body) => send(status, { "Content-Type": "text/html" }, body);
    const js = (status, body) => send(status, { "Content-Type": "application/javascript" }, body);
    if (req.method !== "GET") {
      send(405, {}, "");
      return;
    }
    if (url.pathname === "/login.html") {
      html(200, NO_FORM_JS_LOGIN_HTML);
      return;
    }
    if (url.pathname === "/js/mainPage.js") {
      if (mode === "js-404") { send(404, { "Content-Type": "text/plain" }, "Not found"); return; }
      js(200, MAIN_PAGE_JS);
      return;
    }
    if (url.pathname === "/js/misc.js") {
      js(200, MISC_JS);
      return;
    }
    if (url.pathname === "/js/language.js") {
      js(200, LANGUAGE_JS);
      return;
    }
    if (url.pathname === "/action/main.html") {
      if (mode === "session-dead-no-form") { html(200, FRAMESET_HTML); return; }
      html(200, NO_FORM_HTML);
      return;
    }
    if (url.pathname === "/action/menu.html") {
      html(200, MENU_HTML);
      return;
    }
    if (url.pathname === "/action/onu_list.html" || url.pathname === "/action/onu_opm_diag.html" || url.pathname === "/onu_opm_diag.html") {
      if (mode === "session-dead-no-form") { html(200, REDIRECT_HTML); return; }
      send(404, { "Content-Type": "text/plain" }, "Not found");
      return;
    }
    if (url.pathname === "/") {
      html(200, NO_FORM_HTML);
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

test("parser: $.ajax blocks and $.post shorthand yield method, URL, field names (never values), and the hash hint", () => {
  const calls = extractAjaxCalls(MAIN_PAGE_JS);
  const login = calls.find((c) => c.url === "/action/loginCheck");
  assert.equal(login.method, "POST");
  assert.deepEqual(login.fields, ["username", "password", "lang", "token"]);
  assert.equal(login.hash, "hex_md5");
  assert.equal(calls.find((c) => c.url === "/action/getOnuList").method, "GET");
  assert.equal(calls.find((c) => c.url === "/action/getOpm").method, "POST");
  // Data as a query string: keys only, never the values.
  const qs = extractAjaxCalls(`$.post("/action/login", "username=admin&password=secret-1", function(){});`);
  assert.deepEqual(qs[0].fields, ["username", "password"]);
  assert.equal(describeLoginAjax(MAIN_PAGE_JS).includes("DEFAULT-SECRET-999"), false, "a value inside the JS data must never be surfaced");
  assert.match(describeLoginAjax(MAIN_PAGE_JS), /login AJAX: POST \/action\/loginCheck fields=\[username, password, lang, token\] hash=hex_md5/);
  assert.match(describeLoginAjax(MAIN_PAGE_JS), /other AJAX: \[GET \/action\/getOnuList, POST \/action\/getOpm\]/);
});

test("(a) no <form> on the login page: the structure error surfaces the login $.ajax call from /js/mainPage.js, and vendor libs are never fetched", async () => {
  const { port, requests } = await startMock("no-form-js");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  await assert.rejects(
    loginWebui({ ...base, username: "admin", password: "oltpass" }),
    (error) => {
      assert.match(error.message, /login page structure not recognised/i);
      assert.match(error.message, /no <form> at all/);
      assert.match(error.message, /login JS \(\/js\/mainPage\.js\): login AJAX: POST \/action\/loginCheck fields=\[username, password, lang, token\] hash=hex_md5/);
      assert.match(error.message, /other AJAX: \[GET \/action\/getOnuList, POST \/action\/getOpm\]/, "the data endpoints in mainPage.js must be listed too");
      assert.match(error.message, /login JS \(\/js\/misc\.js\): no login \$\.ajax\/\$\.post call found; other AJAX: \[POST \/action\/getMacTable\]/);
      assert.match(error.message, /login JS \(\/js\/language\.js\): no \$\.ajax\/\$\.post call found/);
      assert.doesNotMatch(error.message, /DEFAULT-SECRET-999/, "a value inside the JS data must never leak into a diagnostic");
      assert.doesNotMatch(error.message, /oltpass/, "passwords must never leak into a diagnostic");
      return true;
    }
  );
  assert.ok(!requests.includes("GET /js/jquery-1.7.1.min.js"), "the vendor jquery lib must never be fetched");
  assert.ok(!requests.includes("GET /js/jquery.i18n.properties-1.0.9.js"), "the vendor i18n lib must never be fetched");
  assert.ok(requests.includes("GET /js/mainPage.js"), "mainPage.js must be fetched");
  assert.ok(requests.includes("GET /js/misc.js"), "misc.js must be fetched");
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, false);
  assert.match(result.error, /login AJAX: POST \/action\/loginCheck/, "the AJAX diagnostic must survive Test Connection's error cap");
});

test("(b) the JS re-fetch is best effort: when /js/mainPage.js 404s, the structure error still stands and says so", async () => {
  const { port } = await startMock("js-404");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  await assert.rejects(
    loginWebui({ ...base, username: "admin", password: "oltpass" }),
    (error) => {
      assert.match(error.message, /login page structure not recognised/i);
      assert.match(error.message, /login JS \(\/js\/mainPage\.js\): fetch failed \(HTTP 404\)/);
      assert.match(error.message, /login JS \(\/js\/misc\.js\):/, "the other scripts must still be described");
      return true;
    }
  );
});

test("(c) session dies after a frameset login: the poll's Not authenticated error carries the login JS diagnostic too", async () => {
  const { port } = await startMock("session-dead-no-form");
  await assert.rejects(
    pollDevice(webuiDevice(port)),
    (error) => {
      assert.match(error.message, /Not authenticated \/ login rejected/);
      assert.match(error.message, /Login page served \(GET \/login\.html\):/);
      assert.match(error.message, /login JS \(\/js\/mainPage\.js\): login AJAX: POST \/action\/loginCheck fields=\[username, password, lang, token\] hash=hex_md5/);
      assert.match(error.message, /other AJAX: \[GET \/action\/getOnuList, POST \/action\/getOpm\]/);
      assert.doesNotMatch(error.message, /DEFAULT-SECRET-999/);
      return true;
    }
  );
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, false);
  assert.match(result.error, /login AJAX: POST \/action\/loginCheck/, "the AJAX diagnostic must survive Test Connection's error cap");
});

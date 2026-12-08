"use strict";
// JS-rendered ONU/OPM/MAC data + structure diagnostics (PR #317 follow-up).
//
// Live fact (user, 2026-12-08, after PR #317 merged + deployed): login
// succeeds, but Test Connection fails with:
//   "VSOL Web UI OPM Diag page structure not recognised (tried:
//    /action/onu_opm_diag.html (404)... /onu_opm_diag.html (HTTP 200,
//    no ONU table found; page title: "OLT Web Management Interface"))"
// So the live /onu_opm_diag.html returns 200 with NO static <table> —
// the firmware renders its ONU/OPM tables from JavaScript data arrays
// (or a different page structure). This PR:
//  - parses ONU/MAC rows from <script> data arrays (`var onuList =
//    [...]`, `ponOnuInfo`) as well as static <table> rows;
//  - tries the frameset at the login path, then /action/main.html,
//    then / and /index.html, until one yields frames or menu links;
//  - puts the discovered frame/menu links AND a sanitized summary of
//    the unparseable page's table/script structure into the diagnostic,
//    so the next live failure can be mapped immediately.
//
// Mocks below use local HTTP servers only. No live DB, no live OLT, no
// live network beyond 127.0.0.1.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { loginWebui } = require("../services/olt/transports/webui");
const vsolWebui = require("../services/olt/vsolWebui");
const { pollDevice, testDevice } = require("../services/olt");

const JS_LOGIN_HTML = `<!DOCTYPE html><html><head><title>VSOL OLT Login</title></head><body>
<h1>VSOL EPON OLT</h1>
<form action="/action/main.html" method="post">
<input type="hidden" name="challengeToken" value="js-token-7">
<label>User <input type="text" name="user" value=""></label>
<label>Pass <input type="password" name="pass" value=""></label>
<input type="submit" value="Login">
</form></body></html>`;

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

const STATUS_PAGE_HTML = `<!DOCTYPE html><html><head><title>Status</title></head><body>
<h1>System Status</h1><p>Uptime 12 days.</p>
</body></html>`;

const JS_ONU_OBJECT_HTML = `<!DOCTYPE html><html><head><title>OLT Web Management Interface</title></head><body>
<h1>ONU List</h1><div id="onuTable"></div>
<script>
var onuList = [
  {onuId: "EPON0/1:2", mac: "aa:bb:cc:dd:ee:02", txPower: "2.10 dBm", rxPower: "-20.50 dBm", status: "Online"},
  {onuId: "EPON0/1:3", mac: "aa:bb:cc:dd:ee:03", txPower: "1.80 dBm", rxPower: "", status: "Offline"},
  {onuId: "EPON0/1:9", mac: "", txPower: "1.00 dBm", rxPower: "-22.00 dBm", status: "Online"}
];
</script></body></html>`;

const JS_ONU_ARRAY_HTML = `<!DOCTYPE html><html><head><title>OLT Web Management Interface</title></head><body>
<h1>OPM Diag</h1><div id="opmTable"></div>
<script>
var ponOnuInfo = [
  ["EPON0/1:2", "aa:bb:cc:dd:ee:02", "2.10 dBm", "-20.50 dBm", "Online"],
  ["EPON0/1:3", "aa:bb:cc:dd:ee:03", "1.80 dBm", "-22.00 dBm", "Offline"]
];
</script></body></html>`;

const JS_MAC_HTML = `<!DOCTYPE html><html><head><title>OLT Web Management Interface</title></head><body>
<h1>Learned MAC Table</h1><div id="macTable"></div>
<script>
var macList = [
  {onuId: "EPON0/1:2", learnedMac: "11:22:33:44:55:66"},
  {onuId: "EPON0/1:3", learnedMac: "11:22:33:44:55:77"}
];
</script></body></html>`;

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

const UNPARSEABLE_HTML = `<!DOCTYPE html><html><head><title>OLT Web Management Interface</title></head><body>
<h1>OLT Web Management Interface</h1>
<table><tr><th>Port</th><th>Status</th></tr><tr><td>PON1</td><td>Up</td></tr></table>
<script>var onuList = []; var sysInfo = {model: "V1601E04-DP"};</script>
</body></html>`;

function createJsMockServer(mode) {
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
        if (params.get("user") === "admin" && params.get("pass") === "oltpass") {
          loggedIn = true;
          html(200, FRAMESET_HTML);
        } else {
          html(200, JS_LOGIN_HTML);
        }
      });
      return;
    }
    if (req.method !== "GET") {
      send(405, {}, "");
      return;
    }
    if (url.pathname === "/") {
      html(200, loggedIn && mode === "frameset-root" ? FRAMESET_HTML : NO_FORM_HTML);
      return;
    }
    if (url.pathname === "/action/main.html") {
      if (loggedIn && mode === "frameset-root") {
        // The main page after login is a plain status page here — the
        // real frameset lives at / instead.
        html(200, STATUS_PAGE_HTML);
        return;
      }
      html(200, loggedIn ? FRAMESET_HTML : JS_LOGIN_HTML);
      return;
    }
    if (url.pathname === "/action/login.html" || url.pathname === "/action/index.html" || url.pathname === "/login.html" || url.pathname === "/login" || url.pathname === "/index.html") {
      html(200, NO_FORM_HTML);
      return;
    }
    if (!loggedIn) {
      send(302, { Location: "/action/main.html" }, "");
      return;
    }
    if (url.pathname === "/action/menu.html") {
      html(200, MENU_HTML);
      return;
    }

    if (mode === "unparseable" && [
      "/action/onu_list.html", "/action/onu_opm_diag.html", "/action/opm_diag.html",
      "/action/opm.html", "/action/onu.html", "/action/pon_onu.html",
      "/onu_opm_diag.html", "/opm_diag.html", "/opm.html", "/onu.html",
      "/pon_onu.html", "/status/onu.html"
    ].includes(url.pathname)) {
      html(200, UNPARSEABLE_HTML);
      return;
    }
    if (mode === "js-object" && url.pathname === "/action/onu_opm_diag.html") {
      // The hardcoded candidate 404s — only the discovered page serves data.
      send(404, { "Content-Type": "text/plain" }, "Not found: " + url.pathname);
      return;
    }
    if (url.pathname === "/action/onu_list.html") {
      if (mode === "js-object") { html(200, JS_ONU_OBJECT_HTML); return; }
      if (mode === "js-array") { html(200, JS_ONU_ARRAY_HTML); return; }
      html(200, ACTION_ONU_HTML);
      return;
    }
    if (url.pathname === "/action/onu_opm_diag.html" || url.pathname === "/onu_opm_diag.html") {
      if (mode === "js-array") { html(200, JS_ONU_ARRAY_HTML); return; }
      html(200, ACTION_ONU_HTML);
      return;
    }
    if (url.pathname === "/action/mac_table.html" || url.pathname === "/mac_table.html") {
      if (mode === "js-object" || mode === "js-array") { html(200, JS_MAC_HTML); return; }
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
  const entry = await createJsMockServer(mode);
  servers.push(entry.server);
  return entry;
}
test.after(() => {
  for (const server of servers) {
    try { server.close(); } catch (_) { /* already closed */ }
  }
});

test("helpers: JS data parsing — object rows, array rows, numeric pon/onu keys, unrelated vars ignored", () => {
  const rows = vsolWebui.parseOnuJsData(JS_ONU_OBJECT_HTML);
  assert.equal(rows.length, 2, "the row with no MAC must be skipped, never invented");
  const byId = new Map(rows.map((r) => [r.onuId, r]));
  assert.equal(byId.get("EPON0/1:2").rxPowerDbm, -20.5);
  assert.equal(byId.get("EPON0/1:2").txPowerDbm, 2.1);
  assert.equal(byId.get("EPON0/1:2").status, "online");
  assert.equal(byId.get("EPON0/1:3").rxPowerDbm, null, "an empty RX string must be null");

  const arrayRows = vsolWebui.parseOnuJsData(JS_ONU_ARRAY_HTML);
  assert.equal(arrayRows.length, 2, "positional ponOnuInfo arrays must parse");
  assert.equal(arrayRows[0].rxPowerDbm, -20.5);
  assert.equal(arrayRows[0].txPowerDbm, 2.1);
  assert.equal(arrayRows[0].status, "online");

  const numericRows = vsolWebui.parseOnuJsData(
    `<script>var onuData = [{pon: 1, onu: 2, mac: "aa:bb:cc:dd:ee:02", rxPower: -20.5, txPower: 2.1, status: "Online"}];</script>`
  );
  assert.equal(numericRows.length, 1, "numeric {pon, onu} keys must build the ONU ID");
  assert.equal(numericRows[0].onuId, "EPON0/1:2");
  assert.equal(numericRows[0].rxPowerDbm, -20.5);

  const ignored = vsolWebui.parseOnuJsData(
    `<script>var chartOptions = [{label: "EPON0/1:2", value: 42}]; var loginHandler = {user: "admin"};</script>`
  );
  assert.equal(ignored.length, 0, "unrelated script vars must not yield ONU rows");

  const macs = vsolWebui.parseMacJsData(JS_MAC_HTML);
  assert.deepEqual(macs.macsByOnu, {
    "EPON0/1:2": ["11:22:33:44:55:66"],
    "EPON0/1:3": ["11:22:33:44:55:77"]
  });

  const structure = vsolWebui.describePageStructure(UNPARSEABLE_HTML);
  assert.match(structure, /tables: 1/);
  assert.match(structure, /first table headers: \[Port, Status\]/);
  assert.match(structure, /scripts: 1 \(vars: onuList, sysInfo\)/);
  assert.match(structure, /OLT Web Management Interface/);
});

test("(a) JS object data: the live-style page (200, title 'OLT Web Management Interface', no <table>) parses via var onuList", async () => {
  const { port, requests } = await startMock("js-object");
  const result = await pollDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.protocol, "web-http");
  assert.equal(result.onuCount, 2, "ONU rows must come from the <script> onuList array");
  assert.deepEqual(result.discoveredPages, {
    onu: "/action/onu_list.html",
    opm: "/action/opm_diag.html",
    mac: "/action/mac_table.html"
  });
  const byId = new Map(result.readings.map((r) => [r.onuId, r]));
  assert.equal(byId.get("EPON0/1:2").raw.pagePath, "/action/onu_list.html");
  assert.equal(byId.get("EPON0/1:2").rxPowerDbm, -20.5);
  assert.equal(byId.get("EPON0/1:2").txPowerDbm, 2.1);
  assert.equal(byId.get("EPON0/1:2").status, "online");
  assert.deepEqual(byId.get("EPON0/1:2").raw.clientMacs, ["11:22:33:44:55:66"]);
  assert.deepEqual(byId.get("EPON0/1:3").raw.clientMacs, ["11:22:33:44:55:77"]);
  assert.ok(!requests.includes("GET /action/onu_opm_diag.html"), "the 404 hardcoded candidate must never be tried when discovery found the page");

  const reachable = await testDevice(webuiDevice(port));
  assert.equal(reachable.reachable, true, "Test Connection must succeed via JS data: " + reachable.error);
  assert.equal(reachable.onuCount, 2);
});

test("(a2) JS array data: positional ponOnuInfo arrays parse with the same dBm rule as tables", async () => {
  const { port } = await startMock("js-array");
  const result = await pollDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.onuCount, 2);
  const byId = new Map(result.readings.map((r) => [r.onuId, r]));
  assert.equal(byId.get("EPON0/1:2").rxPowerDbm, -20.5);
  assert.equal(byId.get("EPON0/1:2").txPowerDbm, 2.1);
  assert.equal(byId.get("EPON0/1:3").rxPowerDbm, -22);
  assert.equal(byId.get("EPON0/1:3").txPowerDbm, 1.8);
});

test("(b) frameset at root: when /action/main.html has no frames, discovery falls through to /", async () => {
  const { port, requests } = await startMock("frameset-root");
  const result = await pollDevice(webuiDevice(port));
  assert.equal(result.supported, true);
  assert.equal(result.onuCount, 2, "the poll must succeed via the root frameset's menu links");
  assert.deepEqual(result.discoveredPages, {
    onu: "/action/onu_list.html",
    opm: "/action/opm_diag.html",
    mac: "/action/mac_table.html"
  });
  assert.equal(result.discoveredFramesetPath, "/", "discovery must report which path served the frameset");
  assert.ok(requests.includes("GET /"), "discovery must try the root frameset");
});

test("(c) unparseable page: the diagnostic names the discovered links AND the page's table/script structure", async () => {
  const { port } = await startMock("unparseable");
  await assert.rejects(
    pollDevice(webuiDevice(port)),
    (error) => {
      assert.match(error.message, /OPM Diag page structure not recognised/i);
      assert.match(error.message, /\/action\/onu_list\.html/, "the diagnostic must name the discovered ONU page that was tried");
      assert.match(error.message, /Discovered pages from the frameset: onu=\/action\/onu_list\.html opm=\/action\/opm_diag\.html mac=\/action\/mac_table\.html/);
      assert.match(error.message, /page title: "OLT Web Management Interface"/, "the live title from the user's report must appear");
      assert.match(error.message, /first table headers: \[Port, Status\]/, "the diagnostic must show the page's table headers");
      assert.match(error.message, /vars: onuList, sysInfo/, "the diagnostic must show the page's script variable names");
      return true;
    }
  );
  const result = await testDevice(webuiDevice(port));
  assert.equal(result.reachable, false);
  assert.match(result.error, /Discovered pages from the frameset/);
  assert.match(result.error, /onuList/);
});

test("(d) login still works when the ONU page is JS-rendered: bad credentials are still an auth failure", async () => {
  const { port } = await startMock("js-object");
  const base = { scheme: "http", host: "127.0.0.1", port, timeoutMs: 5000, rejectUnauthorized: false };
  await assert.rejects(
    loginWebui({ ...base, username: "admin", password: "wrongpass" }),
    (error) => {
      assert.equal(error.authOk, false);
      assert.match(error.message, /login form again/i);
      return true;
    }
  );
});

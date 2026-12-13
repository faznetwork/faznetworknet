"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ipam = require("../services/ipamService");
const ipdr = require("../services/ipdrService");

test("CIDR parse + partial/nested overlap", () => {
  assert.equal(ipam.parseCidr("10.10.0.5/24").cidr, "10.10.0.0/24");
  assert.equal(ipam.parseCidr("bad"), null);
  assert.equal(ipam.cidrsOverlap("10.10.0.0/24", "10.10.0.128/25"), true); // nested
  assert.equal(ipam.cidrsOverlap("10.10.0.0/25", "10.10.0.64/26"), true); // partial
  assert.equal(ipam.cidrsOverlap("10.10.0.0/25", "10.10.0.128/25"), false);
});

test("free subnet finder /26 /28 inside parent avoiding used", () => {
  assert.deepEqual(ipam.findFreeSubnets("10.10.0.0/24", ["10.10.0.0/26", "10.10.0.128/25"], 26),
    ["10.10.0.64/26"]);
  assert.equal(ipam.findFreeSubnets("10.10.0.0/24", [], 28).length, 16);
  assert.deepEqual(ipam.findFreeSubnets("10.10.0.0/26", [], 24), []);
  const ranges = ipam.findFreeRanges("10.10.0.0/29", ["10.10.0.0/30"], ["10.10.0.6"]);
  assert.deepEqual(ranges.map((r) => [r.start, r.end]), [["10.10.0.4", "10.10.0.5"], ["10.10.0.7", "10.10.0.7"]]);
});

test("createSubnet overlap uses inet && same tenant+vrf, rejects 409", async () => {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("cidr &&")) return { rows: [{ id: 9, cidr: "10.10.0.0/24" }] };
    return { rows: [{ id: 1 }] };
  };
  await assert.rejects(() => ipam.createSubnet(7, { cidr: "10.10.0.128/25", vrf: "core" }, { query }), /overlaps/);
  assert.match(calls[0].sql, /tenant_id = \$1/);
  assert.match(calls[0].sql, /cidr && \$2::inet/);
  assert.deepEqual(calls[0].params, [7, "10.10.0.128/25", "core"]);
  assert.equal(calls.length, 1); // no insert on overlap
});

test("pool upsert conflict target matches tenant unique index", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "controllers", "ipPoolController.js"), "utf8");
  assert.equal((src.match(/ON CONFLICT\(tenant_id,device_name,name\)/g) || []).length, 2);
  assert.doesNotMatch(src, /ON CONFLICT\(device_name,name\)/);
  const init = fs.readFileSync(path.join(__dirname, "..", "db", "init.js"), "utf8");
  assert.match(init, /uq_ip_pools_tenant_device_name ON ip_pools \(tenant_id, device_name, name\)/);
  assert.match(init, /syncIpamTables/);
  const scope = fs.readFileSync(path.join(__dirname, "..", "services", "tenantSqlScope.js"), "utf8");
  assert.match(scope, /"ipam_subnets"/); assert.match(scope, /"ipam_address_history"/);
  const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "ipPoolRoutes.js"), "utf8");
  assert.match(routes, /\/ipam\/subnets/); assert.match(routes, /\/ipam\/vlans/); assert.match(routes, /\/ipam\/free/);
});

test("IPDR export streams in chunks, no silent 20k cap", async () => {
  const totalRows = 2500;
  let dataCalls = 0;
  const query = async (sql, params) => {
    if (sql.includes("COUNT(*)")) return { rows: [{ total: totalRows }] };
    dataCalls++;
    const limit = params[params.length - 2], offset = params[params.length - 1];
    const n = Math.max(0, Math.min(limit, totalRows - offset));
    return { rows: Array.from({ length: n }, (_, i) => ({ id: offset + i + 1, username: "u" + (offset + i), status: "closed" })) };
  };
  const chunks = [];
  const result = await ipdr.streamIpdrCsv({}, { query, write: (c) => chunks.push(c), meta: { companyName: "FAZ" }, chunkSize: 1000 });
  assert.equal(result.rows, 2500);
  assert.ok(chunks.length >= 4, "header + >=3 data chunks, got " + chunks.length);
  assert.match(chunks[0], /ISP Name/);
  assert.match(chunks.join(""), /u2499/);
  const ctrl = fs.readFileSync(path.join(__dirname, "..", "controllers", "reportController.js"), "utf8");
  assert.match(ctrl, /streamIpdrCsv/);
  assert.doesNotMatch(ctrl, /limit:20000/);
});

test("ipam i18n parity + UI wiring", () => {
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "public", "locales", "en.json"), "utf8"));
  const bn = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "public", "locales", "bn.json"), "utf8"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  for (const k of ["ipam_registry", "ipam_free_finder", "ipam_vlan_registry"]) assert.ok(en[k] && bn[k], k);
  const admin = fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8");
  assert.match(admin, /ipam-registry\.js\?v=fix-ipam-mt2-20261213/);
});

test("regression: mt helper is shared scope for MikroTik + IPAM loaders", () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "public", "js", "admin-app.js"), "utf8");
  // Brace-depth scope analysis (strings/comments stripped): mt must be
  // declared at the SAME depth as both loader functions (top level = 0),
  // not nested inside one loader. Order-only checks missed this before.
  const stripped = app
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length))
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, (m) => m.replace(/[^\n]/g, " "));
  const depthAt = (idx) => {
    let d = 0;
    for (let i = 0; i < idx; i++) { if (stripped[i] === "{") d++; else if (stripped[i] === "}") d--; }
    return d;
  };
  const defAt = app.indexOf("window.mt = window.mt ||");
  assert.ok(defAt >= 0, "mt assigned to window (truly global)");
  assert.equal(depthAt(defAt), 0, "mt declared at top-level scope");
  assert.equal(depthAt(app.indexOf("async function loadDevices()")), 0, "loadDevices top-level");
  assert.equal(depthAt(app.indexOf("async function loadIpPools()")), 0, "loadIpPools top-level");
  assert.ok(defAt < app.indexOf("async function loadIpPools()"), "mt defined before IPAM loader");
  const ipam = app.slice(app.indexOf("async function loadIpPools()"));
  assert.match(ipam, /window\.mt\('mikrotik_delete', 'Delete'\)/, "IPAM delete uses window.mt");
  const reg = fs.readFileSync(path.join(__dirname, "..", "public", "js", "ipam-registry.js"), "utf8");
  assert.match(reg, /ipam-loading/, "registry waits for pools render before mounting");
  assert.match(reg, /\/api\/ip-pools\/ipam\/vlans/, "registry loads VLANs");
});

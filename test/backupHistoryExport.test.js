"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
const history = require("../services/routerConfigHistoryService");
const status = require("../services/backupStatusService");

test("diffLines reports added/removed and caps size", () => {
  const d = history.diffLines("a\nb\nc", "a\nx\nc\nd");
  assert.equal(d.removedCount, 1); assert.equal(d.addedCount, 2);
  assert.match(d.diffText, /- b/); assert.match(d.diffText, /\+ x/);
  const big = history.diffLines("x\n".repeat(5000), "y\n".repeat(5000));
  assert.ok(Buffer.byteLength(big.diffText) <= history.MAX_DIFF_BYTES + 32);
  assert.equal(history.sha256("abc"), crypto.createHash("sha256").update("abc").digest("hex"));
});

test("recordHistory stores encrypted diff with tenant+device binding", async () => {
  let sql, params;
  const query = async (s, p) => { sql = s; params = p; return { rows: [{ id: 1 }] }; };
  await history.recordHistory({ tenantId: 7, deviceId: 3, backupId: 9, prevText: "set name=A password=secret1", nextText: "set name=B password=secret2", query });
  assert.match(sql, /INSERT INTO router_config_history/);
  assert.equal(params[0], 7); assert.equal(params[1], 3);
  assert.ok(!String(params[8]).includes("secret2"), "diff must be encrypted at rest");
});

test("tenant export excludes secrets and scopes by tenant", async () => {
  const seen = [];
  const query = async (sql, params) => {
    seen.push([sql, params]);
    if (sql.includes("FROM customers")) return { rows: [{ id: 1, full_name: "A", password: "x" }] };
    if (sql.includes("FROM transactions")) return { rows: [{ id: 2, amount: 10, raw_sms: "y" }] };
    return { rows: [{ key: "company_name", value: "FAZ" }, { key: "smtp_password", value: "z" }, { key: "webhook_secret", value: "w" }] };
  };
  const out = await status.buildTenantExport({ query, tenantId: 5 });
  const text = JSON.stringify(out);
  assert.ok(!text.includes("smtp_password") && !text.includes("webhook_secret") && !/"password"/.test(text));
  assert.equal(out.settings.company_name, "FAZ");
  assert.ok(seen.every(([, p]) => p[0] === 5), "every query tenant-scoped");
  assert.ok(!/password|nid_|raw_sms/.test(status.CUSTOMER_COLS + status.PAYMENT_COLS));
});

test("stale logic: >48h stale, fresh ok, no runs honest", () => {
  const now = Date.parse("2026-12-13T00:00:00Z");
  const s = status.summarizeRuns([
    { kind: "router", status: "success", size_bytes: 10, created_at: "2026-12-12T00:00:00Z" }
  ], now);
  assert.equal(s.router.stale, false); assert.equal(s.router.ageHours, 24);
  assert.equal(s.database.noRunsRecorded, true); assert.equal(s.database.stale, true);
  assert.equal(s.staleAlert, false);
  const old = status.summarizeRuns([{ kind: "router", status: "success", created_at: "2026-12-10T00:00:00Z" }], now);
  assert.equal(old.router.stale, true);
});

test("backfill + polish wiring", () => {
  const fs = require("node:fs"); const path = require("node:path");
  const init = fs.readFileSync(path.join(__dirname, "..", "db", "init.js"), "utf8");
  assert.match(init, /backfill:backup:/);
  const admin = fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8");
  assert.match(admin, /rbac-sidebar\.js\?v=hotspot-hardening-20261217/);
  const app = fs.readFileSync(path.join(__dirname, "..", "public", "js", "admin-app.js"), "utf8");
  assert.match(app, /customerImportFileError/);
  const css = fs.readFileSync(path.join(__dirname, "..", "public", "css", "faz-tokens.css"), "utf8");
  assert.match(css, /data-theme="dark"\] \.btn-outline-dark/);
});

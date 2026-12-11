"use strict";

// P2-30: SMS-inbox retention must run per tenant with a scoper-safe DELETE.
// The old WITH...DELETE...USING shape could not be rewritten, so the cron
// pruned every tenant's inbox in one global unscoped pass.
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const { scopeSqlForTenant } = require("../services/tenantSqlScope");
const cleanup = require("../jobs/rawSmsInboxCleanup");

test("raw SMS retention DELETE is scoped on both the outer table and the inner SELECT", async t => {
  const captured = [];
  t.mock.method(db, "query", async (sql, params) => {
    captured.push(String(sql));
    return { rowCount: 0, rows: [] };
  });
  const deleted = await cleanup.deleteInBatches("mfs_sms_inbox");
  assert.equal(deleted, 0);
  assert.equal(captured.length, 1);
  assert.doesNotMatch(captured[0], /WITH\s+old_rows/i, "old WITH...USING shape must be gone");
  assert.doesNotMatch(captured[0], /USING\s+old_rows/i);
  const scoped = scopeSqlForTenant(captured[0], 2);
  const hits = (scoped.match(/tenant_id\s*=\s*2/g) || []).length;
  assert.ok(hits >= 2, `expected tenant filter on outer and inner tables, got ${hits}: ${scoped}`);
  assert.doesNotMatch(scoped, /DELETE FROM \(SELECT/i, "rewriter must not wrap the DELETE target in a subquery");
});

test("raw SMS retention cleanup runs inside the tenant loop", async t => {
  const captured = [];
  t.mock.method(db, "query", async (sql, params) => {
    captured.push(String(sql));
    // forEachActiveTenant's tenant lookup finds no tenants in the mock,
    // so it falls back to root tenant 1 and runs the cleanup once.
    return { rowCount: 0, rows: [] };
  });
  const summary = await cleanup.runRawSmsInboxCleanup();
  assert.equal(summary.retentionDays, 60);
  assert.equal(summary.deleted, 0);
  assert.equal(summary.claimedUnlinkedPreserved, true);
  assert.ok(captured.some((sql) => sql.includes("DELETE FROM mfs_sms_inbox")));
});

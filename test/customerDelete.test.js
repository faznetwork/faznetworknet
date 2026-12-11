"use strict";
// Customer delete: usage FK repair.
// Root cause: the live database still had ON DELETE SET NULL on
// customer_usage_counters.customer_id and customer_usage_daily.customer_id
// while both columns are NOT NULL (and part of the primary key), so deleting
// a customer failed with:
//   null value in column "customer_id" of relation "customer_usage_counters"
//   violates not-null constraint
// db/schema.sql already declared both FKs as ON DELETE CASCADE (live drifted).
// Fix has two layers:
//  - migration converges the live FKs to CASCADE;
//  - removeCustomer explicitly deletes the usage rows inside its transaction,
//    so the delete never depends on the FK action alone.
// mikrotikService.removeCustomer already treats an already-absent PPPoE secret
// as already-cleaned (alreadyAbsent) and only throws on real router failures.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const db = require("../db");

// Intercept requires while loading a module under test (same pattern as
// customer360PaymentHistory.test.js). Needed because services/mikrotikService
// exports a Proxy whose get trap ignores property assignment.
function loadModule(file, mocks) {
  const resolved = path.resolve(__dirname, "../" + file);
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return original.call(this, request, parent, isMain);
  };
  try { delete require.cache[resolved]; return require(resolved); }
  finally { Module._load = original; }
}
function responseRecorder() {
  return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}
function makeReq() {
  return { body: { username: "user1" }, params: {}, tenantScope: { global: true } };
}
// Fake transaction client: records every query in order; information_schema
// probes answer "no such table/column" so optional branches are skipped.
function fakeTxClient(calls) {
  return {
    query: async (sql, params = []) => {
      calls.push({ sql, params });
      return { rows: [] };
    }
  };
}
async function runDelete({ routerResult, routerError }) {
  const txCalls = [];
  let txRan = false;
  const fakeMikrotik = {
    removeCustomer: async () => {
      if (routerError) throw routerError;
      return routerResult;
    }
  };
  const controller = loadModule("controllers/customerController.js", {
    "../services/mikrotikService": fakeMikrotik
  });
  const originalQuery = db.query;
  const originalWithTransaction = db.withTransaction;
  try {
    db.query = async (sql, params = []) => {
      if (sql.includes("FROM customers WHERE LOWER(username)")) return { rows: [{ id: 7, username: "user1" }] };
      return { rows: [] };
    };
    db.withTransaction = async (callback) => {
      txRan = true;
      await callback(fakeTxClient(txCalls));
      return null;
    };
    const req = makeReq();
    const res = responseRecorder();
    await controller.removeCustomer(req, res);
    return { res, txCalls, txRan };
  } finally {
    db.query = originalQuery;
    db.withTransaction = originalWithTransaction;
  }
}
function indexOfSql(calls, needle) {
  return calls.findIndex((c) => c.sql.includes(needle));
}

test("removeCustomer deletes usage counters + daily rows before the customer row, in one transaction", async () => {
  const { res, txCalls, txRan } = await runDelete({ routerResult: { username: "user1", removed: true, alreadyAbsent: false, verifiedAbsent: true, terminatedSessions: 0 } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(txRan, true);
  const counters = indexOfSql(txCalls, "DELETE FROM customer_usage_counters");
  const daily = indexOfSql(txCalls, "DELETE FROM customer_usage_daily");
  const customers = indexOfSql(txCalls, "DELETE FROM customers WHERE");
  const tombstone = indexOfSql(txCalls, "INSERT INTO customer_deletion_tombstones");
  assert.ok(counters >= 0, "counters delete present");
  assert.ok(daily >= 0, "daily delete present");
  assert.ok(customers > counters && customers > daily, "usage rows deleted before the customer row");
  assert.ok(tombstone > customers, "tombstone written after the customer delete");
  assert.deepEqual(txCalls[counters].params, [7]);
  assert.deepEqual(txCalls[daily].params, [7]);
});

test("removeCustomer succeeds when the router secret is already gone", async () => {
  const { res, txRan } = await runDelete({ routerResult: { username: "user1", removed: false, alreadyAbsent: true, verifiedAbsent: true, terminatedSessions: 0 } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(txRan, true);
});

test("a real router failure still aborts the panel delete", async () => {
  const { res, txRan } = await runDelete({ routerError: new Error("connect timeout") });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "MIKROTIK_DELETE_UNCONFIRMED");
  assert.equal(txRan, false);
});

test("migration converges both usage FKs to CASCADE and is idempotent", () => {
  const sql = fs.readFileSync(path.resolve(__dirname, "../migrations/20261203_customer_delete_usage_fk_cascade.sql"), "utf8");
  assert.match(sql, /customer_usage_counters_customer_id_fkey/);
  assert.match(sql, /customer_usage_daily_customer_id_fkey/);
  assert.match(sql, /ON DELETE CASCADE/);
  assert.match(sql, /IF NOT EXISTS/);
  assert.match(sql, /NOT LIKE '%ON DELETE CASCADE%'/);
  assert.match(sql, /DO \$\$/);
});

// P2-20: the invoices delete must bind to the current tenant explicitly
// when the invoices table has a tenant_id column (invoices is not in
// TENANT_SCOPED_TABLES, so the rewriter never scopes it).
test("removeCustomer deletes invoices scoped to the current tenant when the column exists", async () => {
  const txCalls = [];
  let txRan = false;
  const fakeMikrotik = {
    removeCustomer: async () => ({ username: "user1", removed: true, alreadyAbsent: false, verifiedAbsent: true, terminatedSessions: 0 })
  };
  const controller = loadModule("controllers/customerController.js", {
    "../services/mikrotikService": fakeMikrotik
  });
  const originalQuery = db.query;
  const originalWithTransaction = db.withTransaction;
  try {
    db.query = async (sql) => {
      if (sql.includes("FROM customers WHERE LOWER(username)")) return { rows: [{ id: 7, username: "user1" }] };
      return { rows: [] };
    };
    db.withTransaction = async (callback) => {
      txRan = true;
      await callback({
        query: async (sql, params = []) => {
          txCalls.push({ sql, params });
          if (sql.includes("information_schema") && sql.includes("table_name='invoices'")) return { rows: [{ 1: 1 }] };
          return { rows: [] };
        }
      });
      return null;
    };
    const req = { body: { username: "user1" }, params: {}, tenantId: 2, tenantScope: { global: true } };
    const res = responseRecorder();
    await controller.removeCustomer(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(txRan, true);
    const invoices = txCalls.find((c) => c.sql.includes("DELETE FROM invoices"));
    assert.ok(invoices, "invoices delete must run when the table exists");
    assert.match(invoices.sql, /AND tenant_id=\$2/, "invoices delete must carry an explicit tenant filter");
    assert.deepEqual(invoices.params, [7, 2]);
  } finally {
    db.query = originalQuery;
    db.withTransaction = originalWithTransaction;
  }
});

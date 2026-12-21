"use strict";
const assert = require("node:assert/strict");
const db = require("../db");
const tenants = require("../services/tenantContext");
const customers = require("../controllers/customerController");

// Extend the case-specific DB fake with the locked snapshot and the second,
// post-commit transaction. Stub the router resolver to avoid contacting a device.
module.exports = async function runPayment(t, router, invoke) {
  const withTransaction = db.withTransaction;
  let customer, pending, committed = false;
  t.mock.method(customers, "getCustomerRouterService", async target => {
    assert.ok(committed, "router called before payment commit");
    assert.equal(target.username, customer.username);
    return router;
  });
  db.withTransaction = async callback => {
    const writes = [];
    const result = await withTransaction(async client => callback({
      async query(sql, params) {
        if (sql.includes("c.pending_pgw_sync")) {
          assert.match(sql, /FOR UPDATE OF c/);
          assert.deepEqual(params, [1, customer.id, pending]);
          return { rows: [{ ...customer, tenant_id: 1, pending_pgw_sync: pending }] };
        }
        if (sql.startsWith("UPDATE customers SET pending_pgw_sync=NULL")) {
          assert.deepEqual(params, [1, customer.id, pending]);
          pending = null;
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes("FOR UPDATE OF c")) {
          const row = (await db.query(sql.replace(/\s+/g, " "), params)).rows[0];
          assert.deepEqual(params, [row.id, 1, row.username]);
          customer = { ...row };
          return { rows: [customer] };
        }
        if (sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NOW()")) writes.push("claim");
        if (sql.startsWith("INSERT INTO transactions(")) writes.push("record");
        if (sql.startsWith("UPDATE mfs_sms_inbox SET transaction_id=")) writes.push("link");
        if (sql.startsWith("UPDATE transactions SET status='PAID'")) writes.push("settle");
        if (sql.startsWith("UPDATE customers SET package_name=")) {
          writes.push("expiry");
          customer.profile = params[1];
          customer.expiration_date = params[3];
          pending = params[6];
          assert.ok(pending);
        }
        if (/^(UPDATE mfs_sms_inbox|INSERT INTO transactions\()/.test(sql)) return db.query(sql, params);
        return client.query(sql, params);
      }
    }));
    if (!committed) {
      assert.deepEqual(writes.sort(), ["claim", "expiry", "link", "record", "settle"]);
      committed = true;
    }
    return result;
  };
  try {
    await tenants.runWithTenant(1, invoke);
    assert.equal(pending, null, "expected successful router acknowledgement");
  } finally {
    db.withTransaction = withTransaction;
  }
};

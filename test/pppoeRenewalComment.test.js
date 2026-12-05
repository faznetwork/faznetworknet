"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const renewalService = require("../services/renewalService");
const paymentController = require("../controllers/paymentController");
const pppoeController = require("../controllers/pppoeController");

test("PPPoE renewal writes ONLY EXP: YYYY-MM-DD to the MikroTik secret comment", async () => {
  const originalApply = renewalService.applyRouterRenewal;
  const calls = [];
  try {
    renewalService.applyRouterRenewal = async (router, username, options) => { calls.push({ username, options }); return { username, profile: options.profile, comment: options.comment }; };
    const customer = { id: 28, username: "10018", full_name: "Mithun Debnath", phone: "01737576877", password: "10018", profile: "45 Mbps", profile_name: "45 Mbps", plan_name: "Home 500", pool_name: "", price: 500, duration_months: 1, expiration_date: "2027-01-05" };
    const renewal = await paymentController.renewCustomer(customer, { persist: false });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].username, "10018");
    assert.match(calls[0].options.comment, /^EXP: \d{4}-\d{2}-\d{2}$/);
    assert.equal(calls[0].options.comment, "EXP: " + renewal.expiration);
    assert.ok(!calls[0].options.comment.includes("Mithun"), "no customer name in the router comment");
    assert.ok(!calls[0].options.comment.includes("01737576877"), "no phone in the router comment");
    assert.equal(renewal.comment, calls[0].options.comment);
  } finally {
    renewalService.applyRouterRenewal = originalApply;
  }
});

test("router import of an EXP-only secret names the customer by username, never by the EXP text", async () => {
  const originalQuery = db.query, originalWithTransaction = db.withTransaction;
  const originalProfiles = mikrotik.fetchExistingProfiles, originalSecrets = mikrotik.fetchExistingSecrets;
  const inserts = [];
  try {
    mikrotik.fetchExistingProfiles = async () => [];
    mikrotik.fetchExistingSecrets = async () => [{ name: "10099", password: "pw", profile: "45 Mbps", service: "pppoe", callerId: "", disabled: false, comment: "EXP: 2027-01-05", localAddress: "", remoteAddress: "", raw: {} }];
    db.withTransaction = async (callback) => callback({ query: async (sql, params = []) => {
      if (sql.includes("INSERT INTO customers")) { inserts.push(params); return { rows: [], rowCount: 1 }; }
      if (sql.includes("SELECT id FROM customers")) return { rows: [] };
      if (sql.includes("SELECT 1 FROM customers WHERE phone=")) return { rows: [] };
      if (sql.includes("SELECT LOWER(username) AS username FROM customer_deletion_tombstones")) return { rows: [] };
      return { rows: [], rowCount: 0 };
    } });
    db.query = async () => { throw new Error("unexpected direct db.query"); };
    const summary = await pppoeController.syncFromRouter();
    assert.equal(summary.importedCustomers, 1);
    assert.equal(inserts.length, 1);
    assert.equal(inserts[0][0], "10099", "an EXP-only router comment must not become the customer name");
    assert.ok(!String(inserts[0][0]).includes("EXP:"), "the imported name must not contain the EXP text");
  } finally {
    db.query = originalQuery; db.withTransaction = originalWithTransaction;
    mikrotik.fetchExistingProfiles = originalProfiles; mikrotik.fetchExistingSecrets = originalSecrets;
  }
});

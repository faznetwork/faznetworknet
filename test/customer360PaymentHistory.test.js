"use strict";
// Customer 360 payment history: every cash/manual renewal must record a
// transactions row AND appear in the 360 Record of Payment.
// Root causes fixed:
//  - markPaid renewed without writing any transactions row.
//  - Reseller renew wrote only to the reseller ledger, never transactions.
//  - The 360 modal (profile()) showed only the latest 3 payments, so a
//    customer with many transactions lost cash renewals from view.
//  - The 360 payments query matched sender_phone by exact string, so a row
//    stored in 0-form never matched a customer stored in 880-form (and
//    hotspot cash rows matched by phone polluted the PPPoE history).
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const customerController = require("../controllers/customerController");
const resellerFinanceService = require("../services/resellerFinanceService");
const notificationDispatcher = require("../services/notificationDispatcher");
const Module = require("node:module");
const path = require("node:path");

// Intercept requires while loading a module under test (same pattern as
// requestTimeoutSweep.test.js). Needed because services/mikrotikService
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
function mockDispatcher() {
  const original = notificationDispatcher.dispatchNotification;
  notificationDispatcher.dispatchNotification = () => ({ accepted: true, task: Promise.resolve({ success: true, results: [] }) });
  return () => { notificationDispatcher.dispatchNotification = original; };
}
// JS mirror of the new 360 payments predicate (username OR normalized-phone
// for non-cash channels, phone arm only for rows not already matched to
// something else). The fake db applies it so the resolver test proves
// the intended semantics; the SQL-capture assertions prove the code path.
function norm0(p) {
  const d = String(p || "").replace(/[^0-9]/g, "");
  if (d.length === 13 && d.startsWith("880")) return "0" + d.slice(3);
  return d;
}
function txMatches360(tx, username, phone0) {
  if (String(tx.matched_username || "").toLowerCase() === String(username).toLowerCase()) return true;
  if (!phone0) return false;
  const sender = norm0(tx.sender_phone);
  return tx.channel !== "cash" && !tx.matched_username && (sender === phone0 || sender === "880" + phone0.slice(1));
}
const customerRow = {
  id: 7, username: "user1", full_name: "Test User", phone: "8801712345678",
  email: "user@example.com", whatsapp_phone: "", package_name: "45 Mbps", profile: "45 Mbps",
  monthly_bill: 500, password: "pw", expiration_date: "2026-12-05", billing_cycle: "monthly",
  billing_duration_days: null, billing_expiry_override: false, status: "active",
  connection_date: "2026-11-01", installation_address: "House 1", pop_id: null,
  phone_verified_at: null, email_verified_at: null,
};
const pppoeRow = { username: "user1", password: "pw", profile: "45 Mbps", phone: "01712345678", caller_id: "" };

test("markPaid inserts a cash transactions row so the renewal shows in 360", async () => {
  const originalQuery = db.query;
  const originalUpdate = mikrotik.updateSecret, originalKick = mikrotik.kickActiveUser;
  const restoreDispatcher = mockDispatcher();
  const calls = [];
  try {
    mikrotik.updateSecret = async () => ({ username: "user1" });
    mikrotik.kickActiveUser = async () => ({ username: "user1", kicked: true });
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT * FROM customers WHERE LOWER(username)")) return { rows: [customerRow] };
      if (sql.includes("SELECT * FROM pppoe_users WHERE LOWER(username)")) return { rows: [pppoeRow] };
      if (sql.includes("SELECT profile_name,duration_months FROM packages")) return { rows: [{ profile_name: "45 Mbps" }] };
      return { rows: [] };
    };
    const res = responseRecorder();
    await customerController.markPaid({ tenantId: 1, body: { username: "user1" }, session: { adminUser: "rabbi" }, ip: "test" }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    const tx = calls.find((c) => c.sql.startsWith("INSERT INTO transactions"));
    assert.ok(tx, "markPaid must insert a transactions row");
    assert.match(tx.sql, /VALUES\(\$5,'cash',\$1,\$2,'PAID',\$3,\$4,TRUE,'pppoe'\)/);
    assert.match(tx.params[0], /^CASH-\d+-7$/);
    assert.equal(tx.params[1], 500);
    assert.equal(tx.params[2], "user1");
    assert.equal(tx.params[3], "8801712345678", "markPaid stores the raw phone like renew(); the 360 query normalizes on read");
    const audit = calls.find((c) => c.sql.includes("INSERT INTO audit_logs"));
    assert.ok(audit, "markPaid must log the RENEW audit");
    const details = JSON.parse(audit.params[3] || "{}");
    assert.equal(details.trxId, tx.params[0]);
    assert.equal(details.method, "cash");
    assert.equal(details.amount, 500);
  } finally {
    db.query = originalQuery;
    mikrotik.updateSecret = originalUpdate;
    mikrotik.kickActiveUser = originalKick;
    restoreDispatcher();
  }
});

test("markPaid for a router-only customer still records the payment row", async () => {
  const originalQuery = db.query;
  const originalUpdate = mikrotik.updateSecret, originalKick = mikrotik.kickActiveUser;
  const restoreDispatcher = mockDispatcher();
  const calls = [];
  try {
    mikrotik.updateSecret = async () => ({ username: "user1" });
    mikrotik.kickActiveUser = async () => ({ username: "user1", kicked: true });
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT * FROM customers WHERE LOWER(username)")) return { rows: [] };
      if (sql.includes("SELECT * FROM pppoe_users WHERE LOWER(username)")) return { rows: [pppoeRow] };
      if (sql.includes("SELECT profile_name,duration_months FROM packages")) return { rows: [{ profile_name: "45 Mbps" }] };
      return { rows: [] };
    };
    const res = responseRecorder();
    await customerController.markPaid({ tenantId: 1, body: { username: "user1" }, session: { adminUser: "rabbi" }, ip: "test" }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    const tx = calls.find((c) => c.sql.startsWith("INSERT INTO transactions"));
    assert.ok(tx, "router-only markPaid must still record the payment (matched by username when the panel row appears)");
    assert.equal(tx.params[2], "user1");
    assert.equal(tx.params[3], "01712345678");
  } finally {
    db.query = originalQuery;
    mikrotik.updateSecret = originalUpdate;
    mikrotik.kickActiveUser = originalKick;
    restoreDispatcher();
  }
});

test("360 Record of Payment: cash renewal shows, hotspot cash noise does not, MFS claim matches across phone forms", async () => {
  const originalQuery = db.query;
  const calls = [];
  const canned = [
    { trx_id: "CASH-1795000000000-7", channel: "cash", status: "PAID", matched_username: "user1", sender_phone: "01712345678", amount: 500, created_at: "2026-12-02T10:00:00Z" },
    { trx_id: "DKB7C03UFH", channel: "bkash", status: "unmatched", matched_username: null, sender_phone: "8801712345678", amount: 500, created_at: "2026-12-03T10:00:00Z" },
    { trx_id: "ADM-MANUAL-90", channel: "cash", status: "processed", matched_username: "DRUYYKQE", sender_phone: "01712345678", amount: 500, created_at: "2026-12-04T10:00:00Z" },
    { trx_id: "DJQ2KAPMP0", channel: "bkash", status: "processed", matched_username: "CA:3E:69:AD:93:A4", sender_phone: "01712345678", amount: 20, created_at: "2026-10-26T10:00:00Z" },
    { trx_id: "DJH449T0K2", channel: "bkash", status: "processed", matched_username: "01814237287", sender_phone: "01712345678", amount: 20, created_at: "2026-10-16T10:00:00Z" },
    { trx_id: "CASH-1794000000000-7", channel: "cash", status: "PAID", matched_username: "user1", sender_phone: "01712345678", amount: 500, created_at: "2026-11-02T10:00:00Z" },
  ];
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT * FROM customers WHERE (id::text=$1")) return { rows: [customerRow] };
      if (sql.includes("FROM pppoe_users WHERE LOWER(username)")) return { rows: [pppoeRow] };
      if (sql.includes("FROM pppoe_live_sessions")) return { rows: [] };
      if (sql.includes("FROM packages ORDER BY price")) return { rows: [{ id: 1, name: "45 Mbps", profilename: "45 Mbps", poolname: "", price: 500, durationmonths: 1, ratelimit: "", remoteaddress: "" }] };
      if (sql.includes("FROM transactions WHERE LOWER")) {
        const phone0 = params[1] || "";
        const matched = canned.filter((t) => txMatches360(t, params[0], phone0));
        return { rows: matched.map((t) => ({ trx_id: t.trx_id, amount: t.amount, method: t.channel, created_at: t.created_at, status: t.status })) };
      }
      return { rows: [] };
    };
    const res = responseRecorder();
    const tenantContext = require("../services/tenantContext");
    await tenantContext.run(1, () => customerController.getCustomerProfileById({ params: { id: "7" }, tenantScope: { global: true } }, res));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    const shown = (res.body.payments || []).map((p) => p.trxId);
    assert.ok(shown.includes("CASH-1795000000000-7"), "cash renewal must show in 360");
    assert.ok(shown.includes("CASH-1794000000000-7"), "older cash renewal must show in 360");
    assert.ok(shown.includes("DKB7C03UFH"), "unmatched bKash claim by phone must still show");
    assert.ok(!shown.includes("ADM-MANUAL-90"), "hotspot cash row matching only by phone must NOT pollute the PPPoE history");
    assert.ok(!shown.includes("DJQ2KAPMP0"), "hotspot bKash already matched to a MAC must NOT pollute the PPPoE history");
    assert.ok(!shown.includes("DJH449T0K2"), "hotspot bKash already matched to another phone must NOT pollute the PPPoE history");
    const payQuery = calls.find((c) => c.sql.includes("FROM transactions WHERE LOWER"));
    assert.ok(payQuery, "360 must query transactions");
    assert.match(payQuery.sql, /REGEXP_REPLACE/);
    assert.match(payQuery.sql, /channel<>'cash'/);
    assert.match(payQuery.sql, /LIMIT 50/);
    assert.match(payQuery.sql, /matched_username IS NULL/, "phone arm must only pull rows not already matched to something else");
    assert.equal(payQuery.params[1], "01712345678", "stored 880-form phone must be passed as 0-form for matching");
  } finally {
    db.query = originalQuery;
  }
});

test("360 modal profile() uses the same fixed payments query (LIMIT 50, normalized phone)", async () => {
  const originalQuery = db.query;
  const calls = [];
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("FROM customers WHERE LOWER(BTRIM(username))")) return { rows: [customerRow] };
      if (sql.includes("FROM pppoe_users WHERE LOWER(BTRIM(username))")) return { rows: [pppoeRow] };
      if (sql.includes("FROM packages ORDER BY price")) return { rows: [] };
      return { rows: [] };
    };
    const res = responseRecorder();
    const tenantContext = require("../services/tenantContext");
    await tenantContext.run(1, () => customerController.profile({ query: { username: "user1" }, tenantScope: { global: true } }, res));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    const payQuery = calls.find((c) => c.sql.includes("FROM transactions WHERE LOWER"));
    assert.ok(payQuery, "modal profile() must query transactions");
    assert.match(payQuery.sql, /REGEXP_REPLACE/);
    assert.match(payQuery.sql, /channel<>'cash'/);
    assert.match(payQuery.sql, /LIMIT 50/);
    assert.match(payQuery.sql, /matched_username IS NULL/, "modal phone arm must only pull rows not already matched to something else");
    assert.doesNotMatch(payQuery.sql, /LIMIT 3/);
    assert.equal(payQuery.params[1], "01712345678");
  } finally {
    db.query = originalQuery;
  }
});

test("reseller renew inserts a cash transactions row (idempotent on replay)", async () => {
  const clientCalls = [];
  const customerSelectRow = {
    id: 7, full_name: "Test User", username: "user1", password: "pw", phone: "01712345678",
    package_name: "45 Mbps", profile: "45 Mbps", monthly_bill: 500, charge: 500,
    expiration_date: "2026-12-05", billing_cycle: "monthly", billing_duration_days: null,
    router_id: 3, status: "active", provisioning_status: "provisioned", pop_id: 1,
    router_profile: "45 Mbps", caller_id: null,
  };
  const fakeClient = {
    query: async (sql, params = []) => {
      clientCalls.push({ sql, params });
      if (sql.includes("FROM customers c")) return { rows: [customerSelectRow] };
      return { rows: [] };
    },
  };
  let existingCharge = null;
  const fakeDb = { query: async () => ({ rows: [] }), withTransaction: async (fn) => fn(fakeClient) };
  const fakeFinance = {
    findCustomerCharge: async () => existingCharge,
    prepareCustomerCharge: async () => ({}),
    postCustomerCharge: async () => ({ billingMode: "prepaid", ledgerEntryId: "1" }),
  };
  const fakeRouter = { updateSecret: async () => ({ username: "user1" }), kickActiveUser: async () => ({ username: "user1", kicked: true }) };
  const resellerController = loadModule("controllers/resellerPortalController.js", {
    "../db": fakeDb,
    "./customerController": { ...customerController, getCustomerRouterService: async () => fakeRouter },
    "../services/resellerFinanceService": fakeFinance,
    "../services/resellerBillingAccountService": { ensureBillingAccount: async () => ({}) },
  });
  const req = { params: { id: "7" }, auth: { resellerId: 2 }, tenantScope: { popIds: [1] }, headers: { "idempotency-key": "key-123" } };
  const res = responseRecorder();
  await resellerController.renewCustomer(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  const tx = clientCalls.find((c) => c.sql.startsWith("INSERT INTO transactions"));
  assert.ok(tx, "reseller renew must insert a transactions row for 360");
  assert.match(tx.sql, /ON CONFLICT \(trx_id\) DO NOTHING/);
  assert.equal(tx.params[0], 1);
  assert.equal(tx.params[1], "CASH-RESELLER-key-123");
  assert.equal(tx.params[2], 500);
  assert.equal(tx.params[3], "user1");
  assert.equal(tx.params[4], "01712345678");
  // Replay with the same key: charge already exists, no second row.
  clientCalls.length = 0;
  existingCharge = { existing: { id: 9, description: "Manual renewal for customer user1 through 2027-01-15", account_type: "wallet" } };
  const res2 = responseRecorder();
  await resellerController.renewCustomer(req, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.success, true);
  assert.equal(res2.body.replayed, true);
  assert.equal(clientCalls.filter((c) => c.sql.startsWith("INSERT INTO transactions")).length, 0, "replay must not insert a second payment row");
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

if (!process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY && !process.env.DEVICE_CREDENTIALS_ENCRYPTION_KEY) {
  process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
}

const { encryptEmailSecret } = require("../services/emailService");
const pgw = require("../services/pgw");
const bkashProvider = require("../services/pgw/bkashProvider");
const sslcommerzProvider = require("../services/pgw/sslcommerzProvider");
const aamarpayProvider = require("../services/pgw/aamarpayProvider");
const settingsController = require("../controllers/settingsController");
const { fulfillVerifiedPgwSession, buildReturnRedirectUrl } = require("../controllers/pgwController");

function mockJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    }
  };
}

test("PGW registry resolves dynamic base URLs, encrypts/decrypts secrets, and masks admin/public outputs", () => {
  const rawSettings = {
    pgw_enabled: "true",
    pgw_active_provider: "bkash_tokenized",
    pgw_sandbox_mode: "true",
    pgw_allow_personal_mfs_fallback: "true",
    pgw_bkash_username: "faz_merchant",
    pgw_bkash_password: encryptEmailSecret("super-secret-pass"),
    pgw_bkash_app_key: encryptEmailSecret("bkash_app_key_123456"),
    pgw_bkash_app_secret: encryptEmailSecret("bkash_app_secret_987654"),
    pgw_sslcommerz_store_id: "fazstore01",
    pgw_sslcommerz_store_passwd: encryptEmailSecret("ssl_passwd_abcd"),
    pgw_aamarpay_store_id: "aamarpaytest",
    pgw_aamarpay_signature_key: encryptEmailSecret("dbb74894e82415a2f7ff0ec3a97e4183")
  };

  assert.ok(rawSettings.pgw_bkash_app_secret.startsWith("enc:v1:"), "PGW secret must use enc:v1: AES-256-GCM");

  const bkashCfg = pgw.buildProviderConfig("bkash_tokenized", rawSettings);
  assert.equal(bkashCfg.appKey, "bkash_app_key_123456");
  assert.equal(bkashCfg.appSecret, "bkash_app_secret_987654");
  assert.equal(bkashCfg.password, "super-secret-pass");
  assert.equal(bkashCfg.username, "faz_merchant");

  const sanitized = settingsController.sanitizeSettingsOutput(rawSettings);
  assert.equal("pgw_bkash_app_key" in sanitized, false);
  assert.equal("pgw_bkash_app_secret" in sanitized, false);
  assert.equal("pgw_bkash_password" in sanitized, false);
  assert.equal("pgw_sslcommerz_store_passwd" in sanitized, false);
  assert.equal("pgw_aamarpay_signature_key" in sanitized, false);
  assert.equal(sanitized.pgw_bkash_app_secret_configured, true);
  assert.ok(sanitized.pgw_bkash_app_secret_masked.includes("7654"));

  const pub = pgw.getPublicPgwConfig(rawSettings);
  assert.equal(pub.pgw_enabled, true);
  assert.equal(pub.pgw_active_provider, "bkash_tokenized");
  assert.equal("pgw_bkash_app_secret" in pub, false);
  assert.equal("pgw_bkash_app_key" in pub, false);

  const req = {
    protocol: "https",
    headers: { "x-forwarded-proto": "https", "x-forwarded-host": "pay.isp-example.net" }
  };
  const baseUrl = pgw.resolveBaseUrl(req, {});
  assert.equal(baseUrl, "https://pay.isp-example.net");
  const urls = pgw.buildCallbackUrls(baseUrl, "sslcommerz", "PGW-101");
  assert.equal(urls.success, "https://pay.isp-example.net/api/pgw/callback/sslcommerz/success?tran_id=PGW-101");
  assert.equal(urls.ipn, "https://pay.isp-example.net/api/pgw/callback/sslcommerz/ipn?tran_id=PGW-101");
});

test("PGW resolveBaseUrl uses canonical APP_BASE_URL / PUBLIC_BASE_URL without subdomain prefixes", () => {
  const prevApp = process.env.APP_BASE_URL;
  const prevPub = process.env.PUBLIC_BASE_URL;
  process.env.APP_BASE_URL = "https://isp.faznetwork.com";
  process.env.PUBLIC_BASE_URL = "https://faznetwork.com";
  try {
    const tenantReq = {
      protocol: "https",
      headers: { "x-forwarded-proto": "https", "x-forwarded-host": "isp.faznetwork.com" },
      tenantId: 2
    };
    assert.equal(pgw.resolveBaseUrl(tenantReq, {}), "https://isp.faznetwork.com");
    const urls = pgw.buildCallbackUrls(pgw.resolveBaseUrl(tenantReq, {}), "bkash_tokenized", "PGW-T2-9");
    assert.equal(urls.success, "https://isp.faznetwork.com/api/pgw/callback/bkash_tokenized/success?tran_id=PGW-T2-9");
  } finally {
    if (prevApp === undefined) delete process.env.APP_BASE_URL;
    else process.env.APP_BASE_URL = prevApp;
    if (prevPub === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = prevPub;
  }
});

test("PGW callback resolves the session tenant, not the callback Host", async (t) => {
  const tenantContext = require("../services/tenantContext");
  const db = require("../db");
  const { handleCallback } = require("../controllers/pgwController");
  const seen = [];
  t.mock.method(db, "query", async (text) => {
    const store = tenantContext.getTenantStore();
    seen.push({
      sql: String(text).slice(0, 70),
      tenantId: tenantContext.getCurrentTenantId(),
      unscoped: store?.unscoped === true
    });
    if (String(text).includes("FROM pgw_checkout_sessions WHERE tran_id")) {
      return { rows: [{ id: 55, tran_id: "PGW-T2-1", provider: "bkash_tokenized", tenant_id: 2, purpose: "bill_payment", status: "initiated", credited_at: null, gateway_payload: {} }] };
    }
    if (String(text).includes("UPDATE pgw_checkout_sessions")) return { rows: [], rowCount: 1 };
    if (String(text).includes("SELECT status, credited_at FROM pgw_checkout_sessions")) return { rows: [{ status: "failed", credited_at: null }] };
    throw new Error("Unexpected PGW callback SQL: " + text);
  });
  const req = {
    params: { provider: "bkash_tokenized", outcome: "fail" },
    query: { tran_id: "PGW-T2-1" },
    body: {},
    headers: { host: "faznetwork.com" }
  };
  let redirected = null;
  const res = {
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
    redirect(code, url) { redirected = { code, url }; return this; }
  };
  // The gateway called back on the ROOT host even though the checkout
  // belongs to tenant 2: the session must still be found and the fail
  // update must run inside tenant 2, never tenant 1.
  await tenantContext.run(1, () => handleCallback(req, res));
  assert.ok(redirected, "fail outcome must redirect");
  assert.match(redirected.url, /pgw_status=failed/);
  const lookup = seen.find((s) => s.sql.includes("FROM pgw_checkout_sessions WHERE tran_id"));
  assert.ok(lookup, "session lookup must run");
  assert.equal(lookup.unscoped, true, "session lookup must be unscoped so a wrong-host callback still finds it");
  const update = seen.find((s) => s.sql.includes("UPDATE pgw_checkout_sessions"));
  assert.ok(update, "fail update must run");
  assert.equal(update.tenantId, 2, "session update must run inside the session tenant (2), not the callback host tenant (1)");
  assert.equal(update.unscoped, false);
});

test("bKash Tokenized provider initiates checkout and enforces server-to-server execute + exact amount check", async () => {
  const calls = [];
  const fetchMock = async (url, opts) => {
    calls.push({ url, opts });
    if (url.endsWith("/tokenized/checkout/token/grant")) {
      return mockJsonResponse({ statusCode: "0000", id_token: "bkash-jwt-token" });
    }
    if (url.endsWith("/tokenized/checkout/create")) {
      return mockJsonResponse({
        statusCode: "0000",
        paymentID: "TR0011TEST",
        bkashURL: "https://sandbox.payment.bkash.com/redirect/TR0011TEST"
      });
    }
    if (url.endsWith("/tokenized/checkout/execute")) {
      return mockJsonResponse({
        statusCode: "0000",
        transactionStatus: "Completed",
        paymentID: "TR0011TEST",
        trxID: "BKH998877",
        currency: "BDT", merchantInvoiceNumber: "PGW-BK-1",
        amount: "500.00"
      });
    }
    throw new Error("Unexpected URL: " + url);
  };

  const config = {
    sandbox: true,
    appKey: "ak",
    appSecret: "as",
    username: "user",
    password: "pw"
  };
  const session = { currency: "BDT", tran_id: "PGW-BK-1", amount: "500.00", customer_id: 42 };
  const callbackUrls = pgw.buildCallbackUrls("https://isp.example.com", "bkash_tokenized", "PGW-BK-1");

  const init = await bkashProvider.initiateCheckout({ session, config, callbackUrls, fetchImpl: fetchMock });
  assert.equal(init.gatewayPaymentId, "TR0011TEST");
  assert.equal(init.checkoutUrl, "https://sandbox.payment.bkash.com/redirect/TR0011TEST");

  const verified = await bkashProvider.verifyPayment({
    session: { ...session, gateway_payment_id: "TR0011TEST" },
    callbackParams: { status: "success", paymentID: "TR0011TEST" },
    config,
    fetchImpl: fetchMock
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.gatewayTrxId, "BKH998877");
  assert.equal(verified.amount, 500);

  // Tampered / mismatched session amount must be rejected
  const mismatch = await bkashProvider.verifyPayment({
    session: { ...session, amount: "800.00", gateway_payment_id: "TR0011TEST" },
    callbackParams: { status: "success", paymentID: "TR0011TEST" },
    config,
    fetchImpl: fetchMock
  });
  assert.equal(mismatch.verified, false);
  assert.match(mismatch.reason, /mismatch/i);
});

test("SSLCommerz provider initiates v4 checkout and verifies via validationserverAPI", async () => {
  const fetchMock = async (url) => {
    if (url.includes("/gwprocess/v4/api.php")) {
      return mockJsonResponse({
        status: "SUCCESS",
        sessionkey: "SSL-SESS-99",
        GatewayPageURL: "https://sandbox.sslcommerz.com/EasyCheckOut/SSL-SESS-99"
      });
    }
    if (url.includes("/validator/api/validationserverAPI.php")) {
      return mockJsonResponse({
        status: "VALID",
        tran_id: "PGW-SSL-1",
        val_id: "VAL-12345",
        bank_tran_id: "BANKTRX-777",
        amount: "750.00"
      });
    }
    throw new Error("Unexpected URL: " + url);
  };

  const config = { sandbox: true, storeId: "testbox", storePasswd: "qwerty" };
  const session = { tran_id: "PGW-SSL-1", amount: "750.00", purpose: "bill_payment" };
  const callbackUrls = pgw.buildCallbackUrls("https://isp.example.com", "sslcommerz", "PGW-SSL-1");

  const init = await sslcommerzProvider.initiateCheckout({
    session,
    config,
    callbackUrls,
    customer: { name: "Rahim", phone: "01711112222", email: "rahim@example.com" },
    fetchImpl: fetchMock
  });
  assert.equal(init.checkoutUrl, "https://sandbox.sslcommerz.com/EasyCheckOut/SSL-SESS-99");

  const verified = await sslcommerzProvider.verifyPayment({
    session,
    callbackParams: { val_id: "VAL-12345", status: "VALID" },
    config,
    fetchImpl: fetchMock
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.gatewayTrxId, "BANKTRX-777");
});

test("aamarpay provider initiates jsonpost checkout and verifies via trxcheck API", async () => {
  const fetchMock = async (url) => {
    if (url.includes("/jsonpost.php")) {
      return mockJsonResponse({
        result: "true",
        payment_url: "https://sandbox.aamarpay.com/paynow.php?track=AAM123"
      });
    }
    if (url.includes("/api/v1/trxcheck/request.php")) {
      return mockJsonResponse({
        pay_status: "Successful",
        mer_txnid: "PGW-AAM-1",
        pg_txnid: "AAMPG-555",
        bank_trxid: "AAMBANK-555",
        amount: "300.00"
      });
    }
    throw new Error("Unexpected URL: " + url);
  };

  const config = { sandbox: true, storeId: "aamarpaytest", signatureKey: "sigkey" };
  const session = { tran_id: "PGW-AAM-1", amount: "300.00", purpose: "wallet_topup" };
  const callbackUrls = pgw.buildCallbackUrls("https://isp.example.com", "aamarpay", "PGW-AAM-1");

  const init = await aamarpayProvider.initiateCheckout({ session, config, callbackUrls, fetchImpl: fetchMock });
  assert.equal(init.checkoutUrl, "https://sandbox.aamarpay.com/paynow.php?track=AAM123");

  const verified = await aamarpayProvider.verifyPayment({
    session,
    callbackParams: { mer_txnid: "PGW-AAM-1", pay_status: "Successful" },
    config,
    fetchImpl: fetchMock
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.gatewayTrxId, "AAMPG-555");
});

test("fulfillVerifiedPgwSession enforces FOR UPDATE + credited_at idempotency and triggers referral bonus once", async () => {
  const state = {
    session: {
      id: 10, tenant_id: 1, currency: "BDT",
      tran_id: "PGW-IDEM-1",
      provider: "sslcommerz",
      purpose: "wallet_topup",
      customer_id: 7,
      package_id: null,
      mac_address: null,
      amount: "500.00",
      status: "pending",
      credited_at: null,
      gateway_payment_id: "VAL-1",
      gateway_trx_id: null,
      gateway_payload: { initMeta: { returnOrigin: "selfcare" } }
    },
    customer: {
      id: 7,
      username: "user1007",
      phone: "01712345678",
      wallet_balance: "150.00"
    },
    walletLedger: [],
    transactions: [],
    referralCalls: []
  };

  const fakeClient = {
    async query(sql, params) {
      if (sql.includes("FROM pgw_checkout_sessions WHERE tran_id = $1 FOR UPDATE")) {
        return { rows: [{ ...state.session }] };
      }
      if (sql.includes("FROM customers WHERE id = $1 FOR UPDATE")) {
        return { rows: [{ ...state.customer }] };
      }
      if (sql.startsWith("UPDATE customers SET wallet_balance")) {
        if (state.customer.wallet_balance !== params[2]) return { rowCount: 0, rows: [] };
        state.customer.wallet_balance = params[0];
        return { rowCount: 1, rows: [{ wallet_balance: params[0] }] };
      }
      if (sql.includes("INSERT INTO customer_wallet_transactions")) {
        state.walletLedger.push({
          customer_id: params[0],
          amount: params[1],
          balance_after: params[2],
          reference_trx_id: params[3],
          idempotency_key: params[6]
        });
        return { rowCount: 1, rows: [{ id: state.walletLedger.length }] };
      }
      if (sql.includes("INSERT INTO transactions")) {
        state.transactions.push({ channel: params[0], trx_id: params[1], amount: params[3] });
        return { rowCount: 1, rows: [{ id: state.transactions.length }] };
      }
      if (sql.includes("UPDATE pgw_checkout_sessions") && sql.includes("status = 'completed'")) {
        state.session.status = "completed";
        state.session.credited_at = new Date().toISOString();
        state.session.gateway_payment_id = params[1] || state.session.gateway_payment_id;
        state.session.gateway_trx_id = params[2];
        state.session.gateway_payload = JSON.parse(params[3]);
        return { rowCount: 1, rows: [{ ...state.session }] };
      }
      throw new Error("Unhandled SQL in fakeClient: " + sql);
    }
  };

  const fakeDb = {
    async withTransaction(fn) {
      return fn(fakeClient);
    }
  };
  const fakeReferral = {
    async creditReferralBonusIfEligible(arg) {
      state.referralCalls.push(arg);
    }
  };

  const first = await require("../services/tenantContext").runWithTenant(1, () => fulfillVerifiedPgwSession(
    "PGW-IDEM-1",
    { verified: true, gatewayPaymentId: "VAL-1", gatewayTrxId: "SSLTRX-900", raw: { status: "VALID", tran_id: "PGW-IDEM-1", bank_tran_id: "SSLTRX-900", val_id: "VAL-1", currency: "BDT", amount: "500.00" } },
    { db: fakeDb, referralService: fakeReferral }
  ));

  assert.equal(first.alreadyFulfilled, false);
  assert.equal(state.customer.wallet_balance, "650.00");
  assert.equal(state.walletLedger.length, 1);
  assert.equal(state.transactions.length, 1);
  assert.equal(state.transactions[0].channel, "sslcommerz");

  // Wait a tick for non-blocking post-commit referral hook
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(state.referralCalls.length, 1);
  assert.deepEqual(state.referralCalls[0], { referredCustomerId: 7, paymentAmount: 500 });

  // Second duplicate IPN / Success callback replay MUST NOT double-credit or re-trigger referral!
  const second = await require("../services/tenantContext").runWithTenant(1, () => fulfillVerifiedPgwSession(
    "PGW-IDEM-1",
    { verified: true, gatewayPaymentId: "VAL-1", gatewayTrxId: "SSLTRX-900", raw: { status: "VALID", tran_id: "PGW-IDEM-1", bank_tran_id: "SSLTRX-900", val_id: "VAL-1", currency: "BDT", amount: "500.00" } },
    { db: fakeDb, referralService: fakeReferral }
  ));
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(second.alreadyFulfilled, true);
  assert.equal(state.customer.wallet_balance, "650.00");
  assert.equal(state.walletLedger.length, 1);
  assert.equal(state.transactions.length, 1);
  assert.equal(state.referralCalls.length, 1);

  assert.equal(
    buildReturnRedirectUrl(first.session, "completed"),
    "/customer/dashboard?pgw_status=completed&tran_id=PGW-IDEM-1"
  );
});

test("fulfillVerifiedPgwSession fulfills bill_payment and hotspot_voucher atomically", async () => {
  // 1) bill_payment
  let billCustomerStatus = "expired";
  let billPaidUntil = null;
  const billDb = {
    async query(sql) { assert.match(sql,/pending_pgw_sync=NULL/); return {rowCount:1}; },
    async withTransaction(fn) {
      return fn({
        async query(sql, params) {
          if (sql.includes("FROM pgw_checkout_sessions WHERE tran_id = $1 FOR UPDATE")) {
            return {
              rows: [{
                id: 21, tenant_id: 2, currency: "BDT", gateway_payment_id: "PAY-21",
                tran_id: "PGW-BILL-21",
                provider: "bkash_tokenized",
                purpose: "bill_payment",
                customer_id: 99,
                amount: "600.00",
                status: "pending",
                credited_at: null,
                gateway_payload: { initMeta: { returnOrigin: "payment" } }
              }]
            };
          }
          if (sql.includes("FROM customers c") && sql.includes("FOR UPDATE OF c")) {
            return {
              rows: [{
                id: 99,
                username: "cust99",
                password: "secret",
                phone: "01811223344",
                package_name: "20Mbps",
                profile: "20Mbps",
                expiration_date: "2090-01-10", billing_cycle: "custom_days", billing_duration_days: 7,
                duration_months: 1,
                pkg_profile: "20Mbps"
              }]
            };
          }
          if (sql.startsWith("UPDATE customers")) {
            billCustomerStatus = "active";
            assert.match(sql,/pending_pgw_sync = \$4/);
            assert.equal(params[3],"PGW-BILL-21");
            billPaidUntil = params[2];
            return { rowCount: 1, rows: [] };
          }
          if (sql.startsWith("UPDATE pppoe_users")) return { rowCount: 1, rows: [] };
          if (sql.includes("INSERT INTO transactions")) return { rowCount: 1, rows: [{ id: 501 }] };
          if (sql.includes("UPDATE pgw_checkout_sessions")) {
            return {
              rowCount: 1,
              rows: [{
                id: 21,
                tran_id: "PGW-BILL-21",
                purpose: "bill_payment",
                status: "completed",
                credited_at: new Date().toISOString(),
                gateway_payload: JSON.parse(params[3])
              }]
            };
          }
          throw new Error("Unexpected bill SQL: " + sql);
        }
      });
    }
  };

  let routerSyncedUser = null;
  const billRes = await require("../services/tenantContext").runWithTenant(2,()=>fulfillVerifiedPgwSession(
    "PGW-BILL-21",
    { verified: true, gatewayPaymentId: "PAY-21", gatewayTrxId: "BKTRX-21", raw: { paymentID: "PAY-21", trxID: "BKTRX-21", merchantInvoiceNumber: "PGW-BILL-21", currency: "BDT", amount: "600.00", transactionStatus: "Completed" } },
    {
      db: billDb,
      referralService: { async creditReferralBonusIfEligible() {} },
      mikrotikService: {
        async updateSecret(u) { routerSyncedUser = u; },
        async kickActiveUser() {}
      }
    }
  ));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(billRes.alreadyFulfilled, false);
  assert.equal(billCustomerStatus, "active");
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(billPaidUntil));
  assert.equal(billPaidUntil,"2090-01-17");
  assert.equal(routerSyncedUser, "cust99");

  // 2) hotspot_voucher
  let createdVoucherMac = null;
  const hsDb = {
    async query() { return { rowCount: 1, rows: [] }; },
    async withTransaction(fn) {
      return fn({
        async query(sql, params) {
          if (sql.includes("FROM pgw_checkout_sessions WHERE tran_id = $1 FOR UPDATE")) {
            return {
              rows: [{
                id: 31, tenant_id: 1, currency: "BDT",
                tran_id: "PGW-HS-31",
                provider: "aamarpay",
                purpose: "hotspot_voucher",
                customer_id: null,
                package_id: "30-Day",
                mac_address: "AA:BB:CC:DD:EE:FF",
                amount: "150.00",
                status: "pending",
                credited_at: null,
                gateway_payload: {
                  initMeta: {
                    returnOrigin: "portal",
                    profileName: "30-Day",
                    profileId: "30-Day",
                    validity: "30d",
                    quota: 0,
                    phone: "01911223344",
                    customerName: "Karim"
                  }
                }
              }]
            };
          }
          if (sql.includes("INSERT INTO transactions")) return { rowCount: 1, rows: [{ id: 601 }] };
          if (sql.includes("SELECT * FROM hotspot_vouchers")) return { rows: [] };
          if (sql.includes("INSERT INTO hotspot_vouchers")) {
            createdVoucherMac = params[0];
            return { rowCount: 1, rows: [{ id: 701, expires_at: new Date().toISOString() }] };
          }
          if (sql.includes("INSERT INTO hotspot_voucher_payments")) return { rowCount: 1, rows: [] };
          if (sql.includes("UPDATE pgw_checkout_sessions")) {
            return {
              rowCount: 1,
              rows: [{
                id: 31,
                tran_id: "PGW-HS-31",
                purpose: "hotspot_voucher",
                status: "completed",
                credited_at: new Date().toISOString(),
                gateway_payload: JSON.parse(params[3])
              }]
            };
          }
          throw new Error("Unexpected hotspot SQL: " + sql);
        }
      });
    }
  };

  const hsRes = await require("../services/tenantContext").runWithTenant(1, () => fulfillVerifiedPgwSession(
    "PGW-HS-31",
    { verified: true, gatewayPaymentId: "AAM-31", gatewayTrxId: "AAMTRX-31", raw: { mer_txnid: "PGW-HS-31", pg_txnid: "AAMTRX-31", pay_status: "Successful", amount: "150.00", currency: "BDT" } },
    {
      db: hsDb,
      mikrotikService: { async rechargeHotspotUser() {} }
    }
  ));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(hsRes.alreadyFulfilled, false);
  assert.equal(hsRes.voucherCode, "AA:BB:CC:DD:EE:FF");
  assert.equal(createdVoucherMac, "AA:BB:CC:DD:EE:FF");
  assert.equal(
    buildReturnRedirectUrl(hsRes.session, "completed", { voucher: hsRes.voucherCode }),
    "/portal?pgw_status=completed&tran_id=PGW-HS-31&voucher=AA%3ABB%3ACC%3ADD%3AEE%3AFF"
  );
});

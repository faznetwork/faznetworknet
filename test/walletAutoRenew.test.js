'use strict';
// Wallet auto-renew (Feature 1): the hourly expiry cron renews an opted-in
// customer from the wallet instead of expiring the line, and the Self-Care
// toggle endpoint flips the preference.
//
// Harness: db.query is stubbed per test (substring-matched SQL, like
// test/customerBillingOverride.test.js); mikrotikService methods and
// walletService.renewWithWallet / whatsappService.sendMessage are stubbed by
// direct property assignment on the cached module objects. The wallet
// service's own idempotency + insufficient-balance behaviour is covered by
// test/customerWallet.test.js (renewWithWallet replay + poor-balance tests);
// these tests cover the cron's decision (renew vs expire) and the toggle
// endpoint. No live rows are written.
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.CUSTOMER_SESSION_SECRET = process.env.CUSTOMER_SESSION_SECRET || 'test-auto-renew-secret';

const db = require('../db');
const mikrotik = require('../services/mikrotikService');
const walletService = require('../services/customerWalletService');
const whatsappService = require('../services/whatsappService');
const billingCron = require('../jobs/billingCron');
const selfCare = require('../controllers/customerSelfCareController');

const CUSTOMER_ID = 9001;
const USERNAME = 'autorenew-user';
const PHONE = '01700000000';
const EXPIRY = '2026-12-06';

function mockRes() {
  return {
    statusCode: 200, payload: null,
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

function sessionReq(username, phone) {
  const token = selfCare.issueToken({ sub: username, type: 'pppoe', name: username, phone });
  return { headers: { cookie: 'faz_customer_session=' + encodeURIComponent(token) }, body: {} };
}

function overdueCustomer(overrides = {}) {
  return {
    id: CUSTOMER_ID,
    username: USERNAME,
    full_name: 'Auto Renew User',
    package_name: 'Test 45 Mbps',
    phone: PHONE,
    expiration_date: EXPIRY,
    status: 'active',
    billing_expiry_override: false,
    wallet_balance: '1000.00',
    wallet_auto_renew: true,
    monthly_bill: '500.00',
    ...overrides
  };
}

// Stubs db.query so runBillingExpiration sees one overdue customer and
// records every query (audit + status updates) for assertion. Also stubs
// db.withTransaction: the expiry path runs its UPDATEs inside a transaction,
// and the fake client records those queries into the same list.
function mockCronDb(t, customer) {
  const seen = [];
  const query = async (sql, params = []) => {
    seen.push({ sql: String(sql), params });
    if (String(sql).includes("key='grace_period_days'")) return { rows: [{ key: 'grace_period_days', value: '0' }] };
    if (String(sql).includes('FROM customers') && String(sql).includes('expiration_date IS NOT NULL')) return { rows: [customer] };
    if (String(sql).includes('FROM customers WHERE expiration_date=')) return { rows: [] };
    if (String(sql).includes('FROM hotspot_vouchers WHERE expires_at IS NOT NULL')) return { rows: [] };
    if (String(sql).includes('SELECT email FROM customers WHERE username=$1')) return { rows: [] };
    return { rows: [], rowCount: 1 };
  };
  t.mock.method(db, 'query', query);
  t.mock.method(db, 'withTransaction', async (callback) => callback({ query }));
  return seen;
}

function stubMikrotik(t) {
  const calls = { ensureExpiredProfile: 0, toggleSecret: [], changeSecretProfile: [], kickActiveUser: [] };
  t.mock.method(mikrotik, 'ensureExpiredProfile', async () => { calls.ensureExpiredProfile++; });
  t.mock.method(mikrotik, 'toggleSecret', async (username) => { calls.toggleSecret.push(username); });
  t.mock.method(mikrotik, 'changeSecretProfile', async (username) => { calls.changeSecretProfile.push(username); });
  t.mock.method(mikrotik, 'kickActiveUser', async () => { calls.kickActiveUser.push(USERNAME); return { kicked: true }; });
  return calls;
}

function stubRenew(t, impl) {
  const calls = [];
  t.mock.method(walletService, 'renewWithWallet', async (args) => {
    calls.push(args);
    return impl(args);
  });
  return calls;
}

function stubWhatsApp(t) {
  const calls = [];
  t.mock.method(whatsappService, 'sendMessage', async (args) => {
    calls.push(args);
    return { success: true, messageId: 'test-msg-1' };
  });
  return calls;
}

test('cron auto-renews an opted-in customer with enough balance and skips expiry', async (t) => {
  const customer = overdueCustomer();
  const seen = mockCronDb(t, customer);
  const router = stubMikrotik(t);
  const renewCalls = stubRenew(t, async () => ({
    replayed: false, newExpiration: '2027-01-06', balanceAfter: 500, ledgerId: 11, price: 500, planName: 'Test 45 Mbps'
  }));
  const waCalls = stubWhatsApp(t);

  const result = await require("../services/tenantContext").runWithTenant(1,()=>billingCron.runBillingExpiration());

  assert.equal(result.renewed, 1);
  assert.equal(result.expired, 0);
  assert.equal(result.failed, 0);
  assert.equal(renewCalls.length, 1);
  assert.equal(renewCalls[0].customerId, CUSTOMER_ID);
  assert.equal(renewCalls[0].idempotencyKey, 'auto-renew:' + CUSTOMER_ID + ':' + EXPIRY);
  assert.equal(renewCalls[0].createdBy, 'billing-cron:auto-renew');
  // No quarantine for the renewed customer: secret never toggled, profile
  // never switched to EXPIRED-PROFILE, session never kicked.
  assert.deepEqual(router.toggleSecret, []);
  assert.deepEqual(router.changeSecretProfile, []);
  assert.deepEqual(router.kickActiveUser, []);
  // No expired-status update for this customer.
  assert.equal(seen.some((q) => q.sql.includes("SET status='expired'")), false);
  // WhatsApp confirmation sent with the renewal details.
  assert.equal(waCalls.length, 1);
  assert.equal(waCalls[0].to, PHONE);
  assert.match(waCalls[0].message, /auto-renewed/i);
  assert.match(waCalls[0].message, /2027-01-06/);
  assert.match(waCalls[0].message, /500/);
  // Audit AUTO_RENEW recorded.
  assert.equal(seen.some((q) => q.sql.includes('INSERT INTO audit_logs') && q.params && q.params.includes('AUTO_RENEW')), true);
});

test('cron expires normally when the wallet is short and never charges', async (t) => {
  const customer = overdueCustomer({ wallet_balance: '100.00' });
  const seen = mockCronDb(t, customer);
  const router = stubMikrotik(t);
  const renewCalls = stubRenew(t, async () => { throw new Error('renewWithWallet must not be called for a short wallet'); });
  const waCalls = stubWhatsApp(t);

  const result = await require("../services/tenantContext").runWithTenant(1,()=>billingCron.runBillingExpiration());

  assert.equal(result.renewed, 0);
  assert.equal(result.expired, 1);
  assert.equal(result.failed, 0);
  assert.equal(renewCalls.length, 0);
  assert.equal(waCalls.length, 0);
  // Normal quarantine path ran.
  assert.deepEqual(router.toggleSecret, [USERNAME]);
  assert.deepEqual(router.changeSecretProfile, [USERNAME]);
  assert.deepEqual(router.kickActiveUser, [USERNAME]);
  assert.equal(seen.some((q) => q.sql.includes("SET status='expired'")), true);
});

test('cron skips expiry when auto-renew charged but router provisioning is pending', async (t) => {
  const customer = overdueCustomer();
  const seen = mockCronDb(t, customer);
  const router = stubMikrotik(t);
  const renewCalls = stubRenew(t, async () => {
    const error = new Error('Renewal was charged but router provisioning is pending.');
    error.code = 'ROUTER_PROVISIONING_PENDING';
    error.charged = true;
    error.newExpiration = '2027-01-06';
    error.balanceAfter = 500;
    throw error;
  });
  const waCalls = stubWhatsApp(t);

  const result = await require("../services/tenantContext").runWithTenant(1,()=>billingCron.runBillingExpiration());

  // The charge stands and the DB renewal is done: never expire a paying
  // customer, and never re-charge on the next run.
  assert.equal(result.renewed, 1);
  assert.equal(result.expired, 0);
  assert.equal(renewCalls.length, 1);
  assert.equal(waCalls.length, 0);
  assert.deepEqual(router.toggleSecret, []);
  assert.equal(seen.some((q) => q.sql.includes("SET status='expired'")), false);
  assert.equal(seen.some((q) => q.sql.includes('INSERT INTO audit_logs') && q.params && q.params.includes('AUTO_RENEW')), true);
});

test('cron expires normally when auto-renew has no plan price', async (t) => {
  const customer = overdueCustomer({ monthly_bill: '0.00' });
  // getCustomerPackage returns no price: the fake db has no package row, so
  // the pre-check sees price 0 and skips the renew call.
  const seen = mockCronDb(t, customer);
  const router = stubMikrotik(t);
  const renewCalls = stubRenew(t, async () => { throw new Error('renewWithWallet must not be called without a plan price'); });

  const result = await require("../services/tenantContext").runWithTenant(1,()=>billingCron.runBillingExpiration());

  assert.equal(result.renewed, 0);
  assert.equal(result.expired, 1);
  assert.equal(renewCalls.length, 0);
  assert.deepEqual(router.toggleSecret, [USERNAME]);
});

test('toggle endpoint turns auto-renew on and off for the logged-in customer', async (t) => {
  const seen = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    seen.push({ sql: String(sql), params });
    if (String(sql).includes('FROM customers WHERE LOWER(username)=LOWER($1)')) {
      return { rows: [{ id: CUSTOMER_ID, username: USERNAME, phone: PHONE, whatsapp_phone: PHONE, wallet_balance: '1000.00', wallet_auto_renew: false }] };
    }
    return { rows: [], rowCount: 1 };
  });

  const onReq = sessionReq(USERNAME, PHONE);
  onReq.body = { enabled: true };
  const onRes = mockRes();
  await selfCare.setWalletAutoRenew(onReq, onRes);
  assert.equal(onRes.statusCode, 200);
  assert.equal(onRes.payload.success, true);
  assert.equal(onRes.payload.autoRenew, true);
  const onUpdate = seen.find((q) => q.sql.includes('UPDATE customers SET wallet_auto_renew'));
  assert.ok(onUpdate);
  assert.deepEqual(onUpdate.params, [true, CUSTOMER_ID]);

  const offReq = sessionReq(USERNAME, PHONE);
  offReq.body = { enabled: false };
  const offRes = mockRes();
  await selfCare.setWalletAutoRenew(offReq, offRes);
  assert.equal(offRes.statusCode, 200);
  assert.equal(offRes.payload.autoRenew, false);
});

test('toggle endpoint rejects a non-boolean and requires a logged-in customer', async (t) => {
  t.mock.method(db, 'query', async (sql) => {
    if (String(sql).includes('FROM customers WHERE LOWER(username)=LOWER($1)')) {
      return { rows: [{ id: CUSTOMER_ID, username: USERNAME, phone: PHONE, whatsapp_phone: PHONE, wallet_balance: '1000.00', wallet_auto_renew: false }] };
    }
    return { rows: [], rowCount: 1 };
  });

  const badReq = sessionReq(USERNAME, PHONE);
  badReq.body = { enabled: 'yes' };
  const badRes = mockRes();
  await selfCare.setWalletAutoRenew(badReq, badRes);
  assert.equal(badRes.statusCode, 400);
  assert.equal(badRes.payload.success, false);

  const anonRes = mockRes();
  await selfCare.setWalletAutoRenew({ headers: {}, body: { enabled: true } }, anonRes);
  assert.equal(anonRes.statusCode, 401);
});

test('dashboard wallet card has the auto-renew toggle and posts to the toggle endpoint', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'customer-dashboard.ejs'), 'utf8');
  assert.match(view, /id="walletAutoRenewToggle"/);
  assert.match(view, /id="walletAutoRenewStatus"/);
  assert.match(view, /When your plan expires, we will renew it from your wallet balance if it covers the plan fee\./);
  assert.match(view, /\/api\/customer\/wallet\/auto-renew/);
  // The toggle reflects the server state (checked when autoRenew is on).
  assert.match(view, /walletAutoRenew\?'checked':''/);
  // The manual "Renew from wallet" button is still there (the toggle is an
  // addition, not a replacement).
  assert.match(view, /id="walletRenewBtn"/);
});

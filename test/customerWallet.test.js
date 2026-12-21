'use strict';
// Customer Wallet — service-level tests (foundation).
//
// Harness: the same mocked-db.withTransaction pattern as
// test/reseller-finance-service.test.js — db.withTransaction is replaced with
// a fake client backed by in-memory state, and transactions are serialized
// through a queue, which is how PostgreSQL FOR UPDATE row locks serialize
// concurrent writers on the same customer row. No live rows are written, so
// there is nothing to clean up: the append-only ledger trigger rejects DELETE
// and the customer FK is ON DELETE RESTRICT, so live test customers with
// ledger rows could not be deleted afterwards anyway.
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db');
const wallet = require('../services/customerWalletService');

const CUSTOMER_ID = 9001;
const USERNAME = 'wallettest-user';

function centsToDecimal(cents) {
  return Math.floor(cents / 100) + '.' + String(cents % 100).padStart(2, '0');
}

// In-memory stand-in for the wallet tables. `balanceCents` is the single
// source of truth, exactly as the locked customers row is in PostgreSQL.
function createFakeDb({ balanceCents, tx }) {
  const state = {
    balanceCents,
    ledger: [],
    nextLedgerId: 1,
    sms: tx ? { ...tx, claimed_at: null, transaction_id: null } : null,
    verifiedTx: null
  };
  let queue = Promise.resolve();
  const client = {
    async query(sql, values) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('FROM customers WHERE id=$1 LIMIT 1 FOR UPDATE')) {
        return { rows: [{ id: CUSTOMER_ID, username: USERNAME, phone: '01700000000', wallet_balance: centsToDecimal(state.balanceCents) }] };
      }
      if (sql.includes('FROM customer_wallet_transactions WHERE reference_trx_id=$1')) {
        const found = state.ledger.find((row) => row.reference_trx_id === values[0]);
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('FROM customer_wallet_transactions WHERE customer_id=$1 AND idempotency_key=$2')) {
        const found = state.ledger.find((row) => row.customer_id === values[0] && row.idempotency_key === values[1]);
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))')) {
        if (!state.sms || String(state.sms.trx_id).toUpperCase() !== String(values[0]).toUpperCase()) return { rows: [] };
        return { rows: [{ ...state.sms }] };
      }
      if (sql.startsWith('UPDATE mfs_sms_inbox SET claimed_at=NOW(), claimed_by=$1, claim_flow=$2 WHERE id=$3 AND claimed_at IS NULL')) {
        if (!state.sms || state.sms.claimed_at) return { rows: [] };
        state.sms.claimed_at = new Date().toISOString();
        state.sms.claimed_by = values[0];
        state.sms.claim_flow = values[1];
        return { rows: [{ id: state.sms.id }] };
      }
      if (sql.startsWith('INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,claimed_at,claimed_by,claim_flow,service_type,reference_user,sale_type)')) {
        state.verifiedTx = { id: 8001, trx_id: values[1], status: 'processing', used: true };
        return { rows: [{ id: 8001 }] };
      }
      if (sql.startsWith('UPDATE mfs_sms_inbox SET transaction_id=$1')) {
        if (state.sms) state.sms.transaction_id = values[0];
        return { rows: [{ id: state.sms ? state.sms.id : null }] };
      }
      if (sql.startsWith("UPDATE transactions SET status='PAID', used=true, needs_reconciliation=false WHERE id=$1 AND status='processing'")) {
        if (state.verifiedTx) state.verifiedTx.status = 'PAID';
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('UPDATE customers SET wallet_balance=')) {
        const balanceAfterCents = wallet.moneyCents(values[0]);
        const lockedCents = wallet.moneyCents(values[2]);
        // Conditional UPDATE: only applies when the locked balance is still
        // the current balance (and, for debits, still covers the amount).
        if (state.balanceCents !== lockedCents) return { rowCount: 0, rows: [] };
        if (values.length > 3 && state.balanceCents < wallet.moneyCents(values[3])) return { rowCount: 0, rows: [] };
        state.balanceCents = balanceAfterCents;
        return { rowCount: 1, rows: [{ wallet_balance: values[0] }] };
      }
      if (sql.includes('INSERT INTO customer_wallet_transactions')) {
        const row = {
          id: state.nextLedgerId++,
          customer_id: values[0],
          type: values[1],
          amount: values[2],
          balance_after: values[3],
          reference_trx_id: values[4],
          note: values[5],
          created_by: values[6],
          idempotency_key: values[7]
        };
        state.ledger.push(row);
        return { rowCount: 1, rows: [{ id: row.id }] };
      }
      throw new Error('Unexpected SQL: ' + sql);
    }
  };
  // Serialize whole transactions: models the FOR UPDATE lock ordering
  // (customer row first) that makes concurrent debits queue in PostgreSQL.
  function withTransaction(callback) {
    const run = queue.then(() => callback(client));
    queue = run.then(() => undefined, () => undefined);
    return run;
  }
  return { state, withTransaction };
}

test('top-up below ৳100 is rejected with MIN_TOPUP', () => {
  assert.throws(() => wallet.validateTopupAmount(50), (e) => e.code === 'MIN_TOPUP');
  assert.throws(() => wallet.validateTopupAmount(99.99), (e) => e.code === 'MIN_TOPUP');
  assert.throws(() => wallet.validateTopupAmount(0), (e) => e.code === 'INVALID_AMOUNT');
  assert.throws(() => wallet.validateTopupAmount(-10), (e) => e.code === 'INVALID_AMOUNT');
  assert.throws(() => wallet.validateTopupAmount(10.005), (e) => e.code === 'INVALID_AMOUNT');
  assert.equal(wallet.validateTopupAmount(100), 100);
});

test('top-up above ৳1000 is allowed with no upper limit', () => {
  assert.equal(wallet.validateTopupAmount(1500), 1500);
  assert.equal(wallet.validateTopupAmount(100000), 100000);
  assert.equal(wallet.validateTopupAmount(1000000.5), 1000000.5);
});

test('duplicate TrxID never double-credits: the second submission replays', async (t) => {
  const fake = createFakeDb({
    balanceCents: 0,
    tx: {
      id: 7001,
      trx_id: 'WALLETTESTTRX1',
      amount: '500.00',
      service_type: 'pppoe',
      reference_user: USERNAME,
      matched_username: null,
      sender_phone: '01700000000'
    }
  });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  const first = await wallet.topupWithTrx({ customerId: CUSTOMER_ID, trxId: ' wallettesttrx1 ', amount: 500, createdBy: 'admin' });
  assert.equal(first.replayed, false);
  assert.equal(first.balanceAfter, 500);
  assert.equal(first.amount, 500);
  const second = await wallet.topupWithTrx({ customerId: CUSTOMER_ID, trxId: 'WALLETTESTTRX1', amount: 500, createdBy: 'admin' });
  assert.equal(second.replayed, true);
  assert.equal(second.ledgerId, first.ledgerId);
  assert.equal(second.balanceAfter, 500);
  assert.equal(fake.state.ledger.length, 1);
  assert.equal(fake.state.balanceCents, 50000);
  assert.equal(fake.state.verifiedTx.status, 'PAID');
});

test('concurrent debits cannot overdraw: exactly one succeeds, the other gets INSUFFICIENT_BALANCE', async (t) => {
  const fake = createFakeDb({ balanceCents: 100000, tx: null });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  // logAuditAction writes via db.query; keep it off the live database.
  t.mock.method(db, 'query', async () => ({ rows: [] }));
  const attempts = await Promise.allSettled([
    wallet.adminAdjust({ customerId: CUSTOMER_ID, amount: 600, type: 'admin_debit', note: 'Concurrent debit A', adminId: 'admin', idempotencyKey: 'wallet-test-debit-a' }),
    wallet.adminAdjust({ customerId: CUSTOMER_ID, amount: 600, type: 'admin_debit', note: 'Concurrent debit B', adminId: 'admin', idempotencyKey: 'wallet-test-debit-b' })
  ]);
  const succeeded = attempts.filter((item) => item.status === 'fulfilled');
  const failed = attempts.filter((item) => item.status === 'rejected');
  assert.equal(succeeded.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.code, 'INSUFFICIENT_BALANCE');
  assert.equal(succeeded[0].value.balanceAfter, 400);
  assert.equal(fake.state.balanceCents, 40000);
  assert.ok(fake.state.balanceCents >= 0);
  assert.equal(fake.state.ledger.length, 1);
});

// ---------------------------------------------------------------------------
// Self-care slice (test 5 + 6, appended 2026-12-06).
//
// These tests exercise the REAL renewWithWallet service (real
// paymentController.getCustomerPackage / renewalExpirationDate /
// persistCustomerRenewal and the real renewalService same-date-monthly rule)
// against the same mocked-db.withTransaction harness as the tests above.
// Only the RouterOS endpoint is stubbed: mikrotikService is replaced in
// require.cache (updateSecret + kickActiveUser record their calls) before
// renewWithWallet lazily requires paymentController, so no live router is
// touched. db.query is mocked per test for the customer/package head lookups
// and the audit-log write. What this does NOT prove: live PostgreSQL
// behaviour (advisory locks, the append-only trigger, the FK) or a live
// RouterOS renewal — those still need a live-DB/router check.
// ---------------------------------------------------------------------------

const RENEW_KEY = 'wallet-test-renew-0001';
const RENEW_PKG = {
  id: CUSTOMER_ID,
  username: USERNAME,
  phone: '01700000000',
  password: 'pppoe-secret',
  plan_name: 'Test 45 Mbps',
  pool_name: 'pool-test',
  price: '500.00',
  duration_months: 1,
  profile_name: 'test-45',
  expiration_date: '2027-01-15'
};

// Fake client for the renewal path: the wallet ledger branches from the
// harness above plus the persistCustomerRenewal updates and the wallet
// transactions row that renewWithWallet writes inside its transaction.
function createRenewFakeDb({ balanceCents }) {
  const state = {
    balanceCents,
    ledger: [],
    nextLedgerId: 1,
    persistedCustomerExpiry: null,
    persistedPppoeExpiry: null,
    walletTransactions: []
  };
  let queue = Promise.resolve();
  const client = {
    async query(sql, values) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('FROM packages WHERE tenant_id=')) return {rows:[{plan_name:RENEW_PKG.plan_name,price:RENEW_PKG.price,duration_months:1,profile_name:RENEW_PKG.profile_name}]};
      if (sql.includes('c.pending_pgw_sync')) {
        assert.match(sql, /FOR UPDATE OF c/);
        assert.equal(values[0], 2);
        return { rows: state.pending === values[2] ? [{ ...RENEW_PKG, tenant_id: 2, profile: RENEW_PKG.profile_name,
          expiration_date: state.persistedCustomerExpiry, pending_pgw_sync: state.pending }] : [] };
      }
      if (sql.startsWith('UPDATE customers SET pending_pgw_sync=NULL')) {
        assert.equal(values[2], state.pending);
        state.pending = null;
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('FROM customers WHERE id=$1 AND tenant_id=$2 LIMIT 1 FOR UPDATE')) {
        assert.equal(values[1], 2);
        return { rows: [{ ...RENEW_PKG, expiration_date: state.persistedCustomerExpiry ?? RENEW_PKG.expiration_date, phone: '01700000000', wallet_balance: centsToDecimal(state.balanceCents) }] };
      }
      if (sql.includes('FROM customer_wallet_transactions WHERE customer_id=$1 AND idempotency_key=$2')) {
        const found = state.ledger.find((row) => row.customer_id === values[0] && row.idempotency_key === values[1]);
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('UPDATE customers SET package_name=')) {
        state.persistedCustomerExpiry = values[3];
        state.pending = values[6];
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('UPDATE pppoe_users SET profile=')) {
        state.persistedPppoeExpiry = values[1];
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('INSERT INTO transactions (channel, trx_id')) {
        state.walletTransactions.push({ trx_id: values[0], sender_phone: values[1], amount: values[2], matched_username: values[3] });
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('UPDATE customers SET wallet_balance=')) {
        const balanceAfterCents = wallet.moneyCents(values[0]);
        const lockedCents = wallet.moneyCents(values[2]);
        if (state.balanceCents !== lockedCents) return { rowCount: 0, rows: [] };
        if (values.length > 3 && state.balanceCents < wallet.moneyCents(values[3])) return { rowCount: 0, rows: [] };
        state.balanceCents = balanceAfterCents;
        return { rowCount: 1, rows: [{ wallet_balance: values[0] }] };
      }
      if (sql.includes('INSERT INTO customer_wallet_transactions')) {
        const row = {
          id: state.nextLedgerId++,
          customer_id: values[0],
          type: values[1],
          amount: values[2],
          balance_after: values[3],
          reference_trx_id: values[4],
          note: values[5],
          created_by: values[6],
          idempotency_key: values[7], renewal_result: values[8]
        };
        state.ledger.push(row);
        return { rowCount: 1, rows: [{ id: row.id }] };
      }
      throw new Error('Unexpected SQL: ' + sql);
    }
  };
  function withTransaction(callback) {
    const run = queue.then(() => callback(client));
    queue = run.then(() => undefined, () => undefined);
    return run;
  }
  return { state, withTransaction };
}

// Serves the two db.query reads renewWithWallet makes outside its
// transaction (customer head row, then getCustomerPackage); the audit-log
// write falls through to an empty result.
function mockRenewReads(t) {
  t.mock.method(db, 'query', async (sql) => {
    if (typeof sql === 'string' && sql.includes('FROM customers WHERE id=$1 LIMIT 1')) {
      return { rows: [{ id: CUSTOMER_ID, username: USERNAME, phone: '01700000000' }] };
    }
    if (typeof sql === 'string' && sql.includes('FROM customers c LEFT JOIN packages p')) {
      return { rows: [{ ...RENEW_PKG }] };
    }
    return { rows: [] };
  });
}

// Stub only the RouterOS endpoint (updateSecret + kickActiveUser) in
// require.cache before paymentController is first required. The stub stays
// in place for the rest of this file; the insufficient-balance test below
// never reaches the router, so it is unaffected by it.
function stubMikrotik(routerCalls) {
  const mikrotikPath = require.resolve('../services/mikrotikService');
  require.cache[mikrotikPath] = {
    id: mikrotikPath,
    filename: mikrotikPath,
    loaded: true,
    exports: {
      getMikroTikService: async function () { return this; },
      updateSecret: async (username, opts) => { routerCalls.push({ kind: 'updateSecret', username, opts }); },
      kickActiveUser: async (username) => { routerCalls.push({ kind: 'kick', username }); }
    }
  };
}

test('successful plan renewal from wallet', async (t) => {
  const routerCalls = [];
  stubMikrotik(routerCalls);
  const fake = createRenewFakeDb({ balanceCents: 100000 });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  mockRenewReads(t);
  const result = await renewScoped({ customerId: CUSTOMER_ID, idempotencyKey: RENEW_KEY, createdBy: 'self-care:' + USERNAME });
  // Charge-first: ৳500 plan price deducted from the ৳1000 balance.
  assert.equal(result.replayed, false);
  assert.equal(result.price, 500);
  assert.equal(result.balanceAfter, 500);
  assert.equal(result.planName, 'Test 45 Mbps');
  // Same-date monthly rule (real renewalService): 2027-01-15 + 1 month.
  assert.equal(result.newExpiration, '2027-02-15');
  assert.equal(fake.state.balanceCents, 50000);
  // Renewal recorded: one renewal_debit ledger row + the renewal persisted
  // on both the customer and the PPPoE user + one wallet transactions row.
  assert.equal(fake.state.ledger.length, 1);
  assert.equal(fake.state.ledger[0].type, 'renewal_debit');
  assert.equal(fake.state.ledger[0].amount, '500.00');
  assert.equal(fake.state.ledger[0].balance_after, '500.00');
  assert.equal(fake.state.ledger[0].idempotency_key, RENEW_KEY);
  assert.equal(fake.state.persistedCustomerExpiry, '2027-02-15');
  assert.equal(fake.state.persistedPppoeExpiry, '2027-02-15');
  assert.equal(fake.state.walletTransactions.length, 1);
  assert.equal(fake.state.walletTransactions[0].trx_id, fake.state.ledger[0].renewal_result.walletTrxId);
  assert.equal(fake.state.walletTransactions[0].amount, '500.00');
  assert.equal(fake.state.walletTransactions[0].matched_username, USERNAME);
  // Router sync after commit: secret updated (EXP comment) then kicked.
  assert.deepEqual(routerCalls.map((call) => call.kind), ['updateSecret', 'kick']);
  assert.equal(routerCalls[0].username, USERNAME);
  assert.equal(routerCalls[0].opts.profile, 'test-45');
  assert.equal(routerCalls[0].opts.comment, 'EXP: 2027-02-15');
  // Replay with the same idempotency key: same ledger row, no second debit,
  // balance unchanged, and acknowledged provisioning is never repeated.
  const replay = await renewScoped({ customerId: CUSTOMER_ID, idempotencyKey: RENEW_KEY, createdBy: 'self-care:' + USERNAME });
  assert.equal(replay.replayed, true);
  assert.equal(replay.ledgerId, result.ledgerId);
  assert.equal(replay.balanceAfter, 500);
  assert.equal(replay.newExpiration, '2027-02-15');
  assert.equal(fake.state.pending, null);
  assert.deepEqual(routerCalls.map(call => call.kind), ['updateSecret', 'kick']);
  assert.equal(fake.state.ledger.length, 1);
  assert.equal(fake.state.balanceCents, 50000);
  assert.equal(fake.state.walletTransactions.length, 1);
});

test('wallet renewal with insufficient balance charges nothing', async (t) => {
  const routerCalls = [];
  stubMikrotik(routerCalls);
  const fake = createRenewFakeDb({ balanceCents: 10000 });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  mockRenewReads(t);
  await assert.rejects(
    () => renewScoped({ customerId: CUSTOMER_ID, idempotencyKey: 'wallet-test-renew-poor', createdBy: 'self-care:' + USERNAME }),
    (e) => e.code === 'INSUFFICIENT_BALANCE'
  );
  assert.equal(fake.state.ledger.length, 0);
  assert.equal(fake.state.balanceCents, 10000);
  assert.equal(fake.state.persistedCustomerExpiry, null);
  assert.equal(fake.state.walletTransactions.length, 0);
  assert.equal(routerCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Admin slice (appended 2026-12-06).
//
// Exercises the REAL adminAdjust service against the same mocked-db
// harness as the tests above (in-memory balance + ledger, db.query mocked
// for the audit-log write). What this does NOT prove: live PostgreSQL
// behaviour (advisory locks, the append-only trigger, the FK) or the HTTP
// controller mapping — those still need a live-DB / live-server check.
// ---------------------------------------------------------------------------

test('admin manual credit and debit', async (t) => {
  const fake = createFakeDb({ balanceCents: 0, tx: null });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  t.mock.method(db, 'query', async () => ({ rows: [] }));
  const credited = await wallet.adminAdjust({ customerId: CUSTOMER_ID, amount: 500, type: 'admin_credit', note: 'Goodwill credit', adminId: 'admin-1', idempotencyKey: 'wallet-test-admin-credit-1' });
  assert.equal(credited.replayed, false);
  assert.equal(credited.balanceAfter, 500);
  assert.equal(fake.state.balanceCents, 50000);
  assert.equal(fake.state.ledger.length, 1);
  assert.equal(fake.state.ledger[0].type, 'admin_credit');
  assert.equal(fake.state.ledger[0].amount, '500.00');
  assert.equal(fake.state.ledger[0].balance_after, '500.00');
  assert.equal(fake.state.ledger[0].note, 'Goodwill credit');
  assert.equal(fake.state.ledger[0].created_by, 'admin-1');
  const debited = await wallet.adminAdjust({ customerId: CUSTOMER_ID, amount: 200, type: 'admin_debit', note: 'Service adjustment', adminId: 'admin-1', idempotencyKey: 'wallet-test-admin-debit-1' });
  assert.equal(debited.replayed, false);
  assert.equal(debited.balanceAfter, 300);
  assert.equal(fake.state.balanceCents, 30000);
  assert.equal(fake.state.ledger.length, 2);
  assert.equal(fake.state.ledger[1].type, 'admin_debit');
  assert.equal(fake.state.ledger[1].created_by, 'admin-1');
  await assert.rejects(
    () => wallet.adminAdjust({ customerId: CUSTOMER_ID, amount: 301, type: 'admin_debit', note: 'Overdraft attempt', adminId: 'admin-1', idempotencyKey: 'wallet-test-admin-debit-2' }),
    (e) => e.code === 'INSUFFICIENT_BALANCE'
  );
  assert.equal(fake.state.ledger.length, 2);
  assert.equal(fake.state.balanceCents, 30000);
  await assert.rejects(
    () => wallet.adminAdjust({ customerId: CUSTOMER_ID, amount: 100, type: 'admin_credit', note: '   ', adminId: 'admin-1', idempotencyKey: 'wallet-test-admin-credit-2' }),
    (e) => e.code === 'NOTE_REQUIRED'
  );
  await assert.rejects(
    () => wallet.adminAdjust({ customerId: CUSTOMER_ID, amount: 100, type: 'admin_debit', note: '', adminId: 'admin-1', idempotencyKey: 'wallet-test-admin-debit-3' }),
    (e) => e.code === 'NOTE_REQUIRED'
  );
  assert.equal(fake.state.ledger.length, 2);
  assert.equal(fake.state.balanceCents, 30000);
});

function renewScoped(args) { return require('../services/tenantContext').runWithTenant(2,()=>wallet.renewWithWallet(args)); }

test('H-01/H-05 distinct concurrent keys extend two periods, replay preserves the first receipt',async t=>{
  const calls=[];
  stubMikrotik(calls);
  const fake=createRenewFakeDb({balanceCents:100000});
  t.mock.method(db,'withTransaction',fake.withTransaction);
  mockRenewReads(t);
  const pay=idempotencyKey=>renewScoped({customerId:CUSTOMER_ID,idempotencyKey});
  const [first,second]=await Promise.all([pay('wallet-key-1'),pay('wallet-key-2')]);
  assert.equal(first.newExpiration,'2027-02-15');
  assert.equal(second.newExpiration,'2027-03-15');
  assert.equal(fake.state.persistedCustomerExpiry,second.newExpiration);
  const replay=await pay('wallet-key-1');
  assert.equal(replay.newExpiration,first.newExpiration);
  assert.equal(replay.balanceAfter,first.balanceAfter);
  assert.equal(fake.state.walletTransactions.length,2);
  assert.equal(fake.state.ledger.length,2);
  assert.equal(fake.state.balanceCents,0);
});

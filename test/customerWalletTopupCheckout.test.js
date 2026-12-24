'use strict';
// Wallet Top-Up Checkout Modal — OTP-gated top-up, Cash In path, pending
// requests and admin approval.
//
// Harness: the mocked-db.withTransaction pattern from
// test/customerWallet.test.js (in-memory balance + ledger + tx row, SQL
// matched by substring, serialized through a queue). The controller-level
// OTP tests stub db.query the way test/customerVerification.test.js does and
// build a real self-care session cookie with the controller's own
// issueToken. Fake SMS samples use the REAL live wording patterns with fake
// numbers and TrxIDs (01700000000 / 76TEST001). No live rows are written.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.OTP_HASH_SECRET = 'test-otp-secret-for-wallet-topup-checkout';
process.env.CUSTOMER_SESSION_SECRET = 'test-customer-session-secret-for-wallet-topup';

const db = require('../db');
const wallet = require('../services/customerWalletService');
const { classifyPaymentKind } = require('../services/paymentWebhookParser');
const selfCare = require('../controllers/customerSelfCareController');
const customerController = require('../controllers/customerController');
const whatsappService = require('../services/whatsappService');

const CUSTOMER_ID = 9001;
const USERNAME = 'wallettest-user';
const PHONE = '01700000000';
const PHONE880 = '8801700000000';
const CUSTOMER2_ID = 9002;
const USERNAME2 = 'wallettest-user2';
const PHONE2 = '01800000000';
const PHONE2_880 = '8801800000000';
const FIXED_CODE = '123456';

// Real live wording patterns (masked numbers / fake TrxIDs).
const NAGAD_CASHIN_SMS = 'Cash In Received.\nAmount: Tk 3350.00\nUddokta: 01700000000\nTxnID: 76TEST001\nBalance: 4118.97\n02/12/2026 20:32';
const BKASH_CASHIN_SMS = 'Cash In Tk 500.00 from 01700000000 successful. Fee Tk 0.00. Balance Tk 1500.00. TrxID BKTEST001';
const SEND_MONEY_SMS = 'You have received Tk 500.00 from 01700000000. Reference: wallettest-user. TrxID: SMTEST001';
const UNKNOWN_SMS = 'You have received Tk 500.00 from 01700000000. TrxID: UNKTEST01';

function centsToDecimal(cents) {
  return Math.floor(cents / 100) + '.' + String(cents % 100).padStart(2, '0');
}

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
  return { headers: { cookie: 'faz_customer_session=' + encodeURIComponent(token) } };
}

// ---------------------------------------------------------------------------
// Service harness: extends the createFakeDb of test/customerWallet.test.js
// with per-customer balances and the wallet_topup_requests branches
// (insert / select / approve). The `tx` fixture is the raw-SMS inbox row
// (the claimable record); `state.verifiedTx` is the verified transactions
// row created by a successful claim — null until claimed.
// ---------------------------------------------------------------------------
function createFakeDb({ balanceCents = 0, tx = null, requests = [] } = {}) {
  const state = {
    balances: new Map([[CUSTOMER_ID, balanceCents], [CUSTOMER2_ID, 0]]),
    ledger: [],
    nextLedgerId: 1,
    sms: tx ? { ...tx, claimed_at: null, transaction_id: null } : null,
    verifiedTx: null,
    requests: (requests || []).map((r) => ({ ...r })),
    nextRequestId: (requests || []).reduce((m, r) => Math.max(m, r.id || 0), 0) + 1
  };
  const customerRows = {
    [CUSTOMER_ID]: { username: USERNAME, phone: PHONE },
    [CUSTOMER2_ID]: { username: USERNAME2, phone: PHONE2 }
  };
  let queue = Promise.resolve();
  const client = {
    async query(sql, values = []) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('FROM customers WHERE id=$1 LIMIT 1 FOR UPDATE')) {
        const id = Number(values[0]);
        const info = customerRows[id];
        if (!info) return { rows: [] };
        return { rows: [{ id, username: info.username, phone: info.phone, wallet_balance: centsToDecimal(state.balances.get(id) || 0) }] };
      }
      if (sql.includes('FROM customer_wallet_transactions WHERE reference_trx_id=$1')) {
        const found = state.ledger.find((row) => row.reference_trx_id === values[0]);
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('FROM customer_wallet_transactions WHERE customer_id=$1 AND idempotency_key=$2')) {
        const found = state.ledger.find((row) => row.customer_id === values[0] && row.idempotency_key === values[1]);
        return { rows: found ? [found] : [] };
      }
      // Raw-SMS inbox lookup, locked (findByTrxIdForUpdate and the approve
      // path use the same SELECT). The SMS row is the claimable record.
      if (sql.includes('FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))')) {
        if (!state.sms || String(state.sms.trx_id).toUpperCase() !== String(values[0]).toUpperCase()) return { rows: [] };
        return { rows: [{ ...state.sms }] };
      }
      // Atomic SMS claim (claimSms): only an unclaimed row can be claimed.
      if (sql.startsWith('UPDATE mfs_sms_inbox SET claimed_at=NOW(), claimed_by=$1, claim_flow=$2 WHERE id=$3 AND claimed_at IS NULL')) {
        if (!state.sms || state.sms.claimed_at) return { rows: [] };
        state.sms.claimed_at = new Date().toISOString();
        state.sms.claimed_by = values[0];
        state.sms.claim_flow = values[1];
        return { rows: [{ id: state.sms.id }] };
      }
      // Approve's best-effort SMS mark (claimed + linked to the verified row).
      if (sql.startsWith('UPDATE mfs_sms_inbox SET claimed_at=NOW(), claimed_by=$1, claim_flow=$2, transaction_id=$3 WHERE id=$4')) {
        if (state.sms && state.sms.id === Number(values[3])) {
          state.sms.claimed_at = new Date().toISOString();
          state.sms.claimed_by = values[0];
          state.sms.claim_flow = values[1];
          state.sms.transaction_id = values[2];
        }
        return { rowCount: 1, rows: [] };
      }
      // Create the verified transactions row (createVerifiedTransaction).
      if (sql.startsWith('INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,claimed_at,claimed_by,claim_flow,service_type,reference_user,sale_type)')) {
        if (state.verifiedTx && String(state.verifiedTx.trx_id).toUpperCase() === String(values[1]).toUpperCase()) return { rows: [] };
        state.verifiedTx = { id: 8001, trx_id: values[1], status: 'processing', used: true };
        return { rows: [{ id: 8001 }] };
      }
      // Approve's verified PAID row: ON CONFLICT (trx_id) DO NOTHING.
      if (sql.startsWith('INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,used,claimed_at,claimed_by,claim_flow,service_type,reference_user)')) {
        if (state.verifiedTx && String(state.verifiedTx.trx_id).toUpperCase() === String(values[1]).toUpperCase()) return { rows: [] };
        state.verifiedTx = { id: 8001, trx_id: values[1], status: 'PAID', used: true };
        return { rows: [{ id: 8001 }] };
      }
      if (sql.startsWith('SELECT id FROM transactions WHERE UPPER(TRIM(trx_id))')) {
        return { rows: state.verifiedTx ? [{ id: state.verifiedTx.id }] : [] };
      }
      // Link the SMS row to its verified transactions row.
      if (sql.startsWith('UPDATE mfs_sms_inbox SET transaction_id=$1')) {
        if (state.sms) state.sms.transaction_id = values[0];
        return { rows: [{ id: state.sms ? state.sms.id : null }] };
      }
      // Release an SMS claim (rollback path).
      if (sql.startsWith('UPDATE mfs_sms_inbox SET claimed_at=NULL')) {
        if (state.sms) { state.sms.claimed_at = null; state.sms.claimed_by = null; state.sms.claim_flow = null; state.sms.transaction_id = null; }
        return { rows: [{ id: state.sms ? state.sms.id : null }] };
      }
      // Finalize the verified row to PAID.
      if (sql.startsWith("UPDATE transactions SET status='PAID', used=true, needs_reconciliation=false WHERE id=$1 AND status='processing'")) {
        if (state.verifiedTx && state.verifiedTx.id === Number(values[0])) state.verifiedTx.status = 'PAID';
        return { rowCount: 1, rows: [] };
      }
      // Rollback path: delete the intermediate processing row.
      if (sql.startsWith("DELETE FROM transactions WHERE id=$1 AND status='processing'")) {
        if (state.verifiedTx && state.verifiedTx.id === Number(values[0])) state.verifiedTx = null;
        return { rows: [{ id: values[0] }] };
      }
      if (sql.includes('UPDATE customers SET wallet_balance=')) {
        const balanceAfterCents = wallet.moneyCents(values[0]);
        const lockedCents = wallet.moneyCents(values[2]);
        const customerId = Number(values[1]);
        const current = state.balances.get(customerId) || 0;
        if (current !== lockedCents) return { rowCount: 0, rows: [] };
        if (values.length > 3 && current < wallet.moneyCents(values[3])) return { rowCount: 0, rows: [] };
        state.balances.set(customerId, balanceAfterCents);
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
      if (sql.includes('INSERT INTO wallet_topup_requests')) {
        const trxId = values[1];
        if (state.requests.some((r) => r.trx_id === trxId)) return { rowCount: 0, rows: [] };
        const row = {
          id: state.nextRequestId++,
          customer_id: values[0],
          trx_id: trxId,
          amount: values[2],
          method: values[3],
          channel: 'cash_in',
          status: 'pending',
          otp_verified_at: new Date(),
          created_at: new Date(),
          reviewed_by: null,
          reviewed_at: null,
          note: null
        };
        state.requests.push(row);
        return { rowCount: 1, rows: [{ id: row.id }] };
      }
      if (sql.includes('FROM wallet_topup_requests WHERE trx_id=$1')) {
        const found = state.requests.find((r) => r.trx_id === values[0]);
        return { rows: found ? [{ ...found }] : [] };
      }
      if (sql.includes('FROM wallet_topup_requests WHERE id=$1 AND customer_id=$2')) {
        const found = state.requests.find((r) => r.id === Number(values[0]) && r.customer_id === Number(values[1]));
        return { rows: found ? [{ ...found }] : [] };
      }
      if (sql.includes("UPDATE wallet_topup_requests SET status='approved'")) {
        const row = state.requests.find((r) => r.id === Number(values[1]) && r.status === 'pending');
        if (!row) return { rowCount: 0, rows: [] };
        row.status = 'approved';
        row.reviewed_by = values[0];
        row.reviewed_at = new Date();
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

// ---------------------------------------------------------------------------
// Controller fake: db.query for the self-care OTP + top-up handlers.
// ---------------------------------------------------------------------------
const CUSTOMER_A = { id: CUSTOMER_ID, username: USERNAME, phone: PHONE, whatsapp_phone: PHONE, wallet_balance: '0.00', wallet_auto_renew: false };
const CUSTOMER_B = { id: CUSTOMER2_ID, username: USERNAME2, phone: PHONE2, whatsapp_phone: PHONE2, wallet_balance: '0.00', wallet_auto_renew: false };

function createControllerFake({ seedVerifications = [] } = {}) {
  const verifications = seedVerifications.map((v) => ({ ...v }));
  let nextVerificationId = verifications.reduce((m, v) => Math.max(m, v.id || 0), 0) + 1;
  const byUsername = {
    [USERNAME.toLowerCase()]: CUSTOMER_A,
    [USERNAME2.toLowerCase()]: CUSTOMER_B
  };
  async function fakeQuery(sql, params = []) {
    const s = String(sql);
    if (s.includes('SELECT id,tenant_id,username,phone,whatsapp_phone,wallet_balance,wallet_auto_renew')) {
      const row = byUsername[String(params[0] || '').toLowerCase()];
      return { rows: row ? [{ ...row }] : [] };
    }
    if (s.startsWith('SELECT created_at FROM customer_verifications')) {
      const [channel, target, hourAgo] = params;
      const rows = verifications.filter((v) => v.channel === channel && v.target === target && new Date(v.created_at) > new Date(hourAgo)).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      return { rows };
    }
    if (s.startsWith('UPDATE customer_verifications SET consumed_at=NOW() WHERE channel=$1 AND target=$2')) {
      const [channel, target] = params;
      verifications.forEach((v) => { if (v.channel === channel && v.target === target && !v.consumed_at) v.consumed_at = new Date(); });
      return { rows: [] };
    }
    if (s.startsWith('INSERT INTO customer_verifications')) {
      const [channel, target, customerId, codeHash, expiresAt] = params;
      const row = { id: nextVerificationId++, customer_id: customerId, channel, target, code_hash: codeHash, verification_token_hash: null, token_expires_at: null, expires_at: expiresAt, attempts: 0, consumed_at: null, created_at: new Date() };
      verifications.push(row);
      return { rows: [{ id: row.id }] };
    }
    if (s.startsWith('UPDATE customer_verifications SET consumed_at=NOW() WHERE id=$1')) {
      const row = verifications.find((v) => v.id === params[0]);
      if (row) row.consumed_at = new Date();
      return { rows: [] };
    }
    if (s.startsWith('SELECT id, code_hash, attempts, expires_at FROM customer_verifications')) {
      const [channel, target, customerId] = params;
      const rows = verifications.filter((v) => v.channel === channel && v.target === target && Number(v.customer_id) === Number(customerId) && !v.consumed_at).sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 1);
      return { rows };
    }
    if (s.startsWith('UPDATE customer_verifications SET attempts=$1')) {
      const [attempts, maxAttempts, id] = params;
      const row = verifications.find((v) => v.id === id);
      if (row) { row.attempts = attempts; if (attempts >= maxAttempts) row.consumed_at = new Date(); }
      return { rows: [] };
    }
    if (s.startsWith('UPDATE customer_verifications SET consumed_at=NOW(), verification_token_hash=$1')) {
      const [tokenHash, tokenExpiresAt, id] = params;
      const row = verifications.find((v) => v.id === id);
      if (row) { row.consumed_at = new Date(); row.verification_token_hash = tokenHash; row.token_expires_at = tokenExpiresAt; }
      return { rows: [] };
    }
    if (s.startsWith('UPDATE customer_verifications SET consumed_at=NOW(), verification_token_hash=NULL')) {
      const [tokenHash, channel, target] = params;
      const customerId = params[3];
      const row = verifications.find((v) => v.verification_token_hash === tokenHash && v.channel === channel && v.target === target && new Date(v.token_expires_at) > new Date() && (customerId === undefined || Number(v.customer_id) === Number(customerId)));
      if (row) { row.consumed_at = new Date(); row.verification_token_hash = null; row.token_expires_at = null; return { rows: [{ id: row.id }] }; }
      return { rows: [] };
    }
    if (s.includes('audit')) return { rows: [] };
    return { rows: [] };
  }
  return { verifications, fakeQuery };
}

// Sends + verifies a wallet OTP for the given customer; returns the token.
// Assumes db.query is already mocked with fake.fakeQuery and the WhatsApp
// sender is stubbed. Uses the fixed test code via crypto.randomInt.
async function issueWalletToken(fake, username, phone) {
  const origRandomInt = crypto.randomInt;
  crypto.randomInt = () => Number(FIXED_CODE);
  try {
    const sendRes = mockRes();
    await selfCare.sendWalletOtp(sessionReq(username, phone), sendRes);
    assert.equal(sendRes.statusCode, 200, 'send should succeed: ' + JSON.stringify(sendRes.payload));
    const verifyRes = mockRes();
    await selfCare.verifyWalletOtp({ ...sessionReq(username, phone), body: { code: FIXED_CODE } }, verifyRes);
    assert.equal(verifyRes.statusCode, 200, 'verify should succeed: ' + JSON.stringify(verifyRes.payload));
    return verifyRes.payload.verificationToken;
  } finally { crypto.randomInt = origRandomInt; }
}

function stubWhatsapp(t, sent, status) {
  t.mock.method(whatsappService, 'sendMessage', async (args) => {
    sent.push(args);
    return { success: true, messageId: 'test-wa' };
  });
  t.mock.method(whatsappService, 'getStatusSnapshot', async () => {
    return { connected: status && status.connected !== undefined ? status.connected : true, status: 'connected' };
  });
}

// WhatsApp send that fails (e.g. the device is not linked): the status
// pre-check still reports connected, so the send is attempted and throws.
function stubWhatsappFailing(t, errorMessage) {
  t.mock.method(whatsappService, 'sendMessage', async () => {
    throw new Error(errorMessage);
  });
  t.mock.method(whatsappService, 'getStatusSnapshot', async () => {
    return { connected: true, status: 'connected' };
  });
}

function cashInTx(overrides) {
  return {
    id: 7001,
    trx_id: '76TEST001',
    amount: '3350.00',
    service_type: 'pppoe',
    reference_user: null,
    matched_username: null,
    sender_phone: PHONE,
    raw_sms: NAGAD_CASHIN_SMS,
    ...(overrides || {})
  };
}

// ---------------------------------------------------------------------------
// (1) Cash In classifier
// ---------------------------------------------------------------------------

test('classifies the real Nagad Cash In SMS wording as cash_in', () => {
  assert.equal(classifyPaymentKind(NAGAD_CASHIN_SMS), 'cash_in');
});

test('classifies bKash Cash In wording as cash_in', () => {
  assert.equal(classifyPaymentKind(BKASH_CASHIN_SMS), 'cash_in');
});

test('classifies a Send Money SMS with a Reference as send_money', () => {
  assert.equal(classifyPaymentKind(SEND_MONEY_SMS), 'send_money');
  assert.equal(classifyPaymentKind('You have received Tk 500.00 from 01700000000. Reference: wallettest-user. TrxID: SMTEST001'), 'send_money');
});

test('classifies an unrecognised SMS as unknown, never as Cash In', () => {
  assert.equal(classifyPaymentKind(UNKNOWN_SMS), 'unknown');
  assert.equal(classifyPaymentKind('Payment received. TrxID XXTEST001'), 'unknown');
  assert.equal(classifyPaymentKind(''), 'unknown');
  assert.equal(classifyPaymentKind(null), 'unknown');
});

// ---------------------------------------------------------------------------
// (2) Exported OTP helpers + customerId binding on consumeVerificationToken
// ---------------------------------------------------------------------------

test('exported OTP helpers match the admin flow and consume binds customerId', async () => {
  assert.equal(customerController.normalizeVerificationPhone('01700000000'), PHONE880);
  assert.equal(customerController.normalizeVerificationPhone('8801700000000'), PHONE880);
  assert.equal(customerController.normalizeVerificationPhone('not-a-phone'), null);
  assert.equal(customerController.VERIFICATION_CODE_TTL_MS, 10 * 60 * 1000);
  assert.equal(customerController.VERIFICATION_TOKEN_TTL_MS, 30 * 60 * 1000);
  assert.equal(customerController.VERIFICATION_MAX_SENDS_PER_HOUR, 3);
  assert.equal(customerController.VERIFICATION_SEND_COOLDOWN_MS, 60 * 1000);
  assert.equal(customerController.VERIFICATION_MAX_ATTEMPTS, 5);
  const expected = crypto.createHmac('sha256', process.env.OTP_HASH_SECRET).update('whatsapp:' + PHONE880 + ':' + FIXED_CODE).digest('hex');
  assert.equal(customerController.hashVerificationCode('whatsapp', PHONE880, FIXED_CODE), expected);
  assert.equal(customerController.safeEqualHex(expected, expected), true);
  assert.equal(customerController.safeEqualHex(expected, '00'.repeat(32)), false);
  assert.equal(customerController.verificationCodeMessage('123456'), 'FAZ NETWORK verification code: 123456. It expires in 10 minutes.');

  const token = crypto.randomBytes(32).toString('hex');
  const rows = [{
    id: 1, verification_token_hash: customerController.hashVerificationToken(token),
    channel: 'whatsapp', target: PHONE880, customer_id: CUSTOMER_ID,
    token_expires_at: new Date(Date.now() + 600000)
  }];
  const client = {
    async query(sql, params) {
      if (String(sql).includes('verification_token_hash=NULL')) {
        const [tokenHash, channel, target] = params;
        const customerId = params[3];
        const row = rows.find((v) => v.verification_token_hash === tokenHash && v.channel === channel && v.target === target && new Date(v.token_expires_at) > new Date() && (customerId === undefined || Number(v.customer_id) === Number(customerId)));
        if (row) { row.verification_token_hash = null; row.token_expires_at = null; return { rows: [{ id: row.id }] }; }
        return { rows: [] };
      }
      throw new Error('Unexpected SQL: ' + sql);
    }
  };
  // Wrong customer: rejected even though channel + target + token match.
  assert.equal(await customerController.consumeVerificationToken(client, { channel: 'whatsapp', target: PHONE880, token, customerId: CUSTOMER2_ID }), false);
  // Right customer: consumed once, then gone (single-use).
  assert.equal(await customerController.consumeVerificationToken(client, { channel: 'whatsapp', target: PHONE880, token, customerId: CUSTOMER_ID }), true);
  assert.equal(await customerController.consumeVerificationToken(client, { channel: 'whatsapp', target: PHONE880, token, customerId: CUSTOMER_ID }), false);
  // Backward compat: no customerId still consumes (existing callers).
  const token2 = crypto.randomBytes(32).toString('hex');
  rows.push({
    id: 2, verification_token_hash: customerController.hashVerificationToken(token2),
    channel: 'whatsapp', target: PHONE880, customer_id: CUSTOMER_ID,
    token_expires_at: new Date(Date.now() + 600000)
  });
  assert.equal(await customerController.consumeVerificationToken(client, { channel: 'whatsapp', target: PHONE880, token: token2 }), true);
});

// ---------------------------------------------------------------------------
// (3) Wallet OTP send / verify (self-care controller)
// ---------------------------------------------------------------------------

test('wallet OTP send issues a code to the customer WhatsApp number and stores the customer id', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  const sent = [];
  stubWhatsapp(t, sent);
  const origRandomInt = crypto.randomInt;
  crypto.randomInt = () => Number(FIXED_CODE);
  try {
    const res = mockRes();
    await selfCare.sendWalletOtp(sessionReq(USERNAME, PHONE), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.message, 'Verification code sent to your WhatsApp.');
    assert.equal(res.payload.retryAfterSeconds, 60);
    assert.equal(JSON.stringify(res.payload).includes(FIXED_CODE), false, 'response must not contain the code');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, PHONE880);
    assert.match(sent[0].message, /^FAZ NETWORK verification code: \d{6}\. It expires in 10 minutes\.$/);
    assert.equal(sent[0].sensitive, true, 'OTP must be marked sensitive so it is never logged');
    assert.equal(fake.verifications.length, 1);
    const row = fake.verifications[0];
    assert.equal(row.channel, 'whatsapp');
    assert.equal(row.target, PHONE880);
    assert.equal(row.customer_id, CUSTOMER_ID);
    assert.notEqual(row.code_hash, FIXED_CODE);
    assert.equal(row.code_hash, crypto.createHmac('sha256', process.env.OTP_HASH_SECRET).update('whatsapp:' + PHONE880 + ':' + FIXED_CODE).digest('hex'));
  } finally { crypto.randomInt = origRandomInt; }
});

test('wallet OTP send returns 503 WHATSAPP_UNAVAILABLE and inserts no row when WhatsApp is disconnected', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  const sent = [];
  stubWhatsapp(t, sent, { connected: false });
  const res = mockRes();
  await selfCare.sendWalletOtp(sessionReq(USERNAME, PHONE), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.payload.code, 'WHATSAPP_UNAVAILABLE');
  assert.equal(res.payload.message, 'WhatsApp is temporarily unavailable. Please try again in a few minutes.');
  assert.doesNotMatch(JSON.stringify(res.payload), /Notification Hub/, 'admin-facing text never reaches the customer');
  assert.equal(sent.length, 0, 'no send attempt when disconnected');
  assert.equal(fake.verifications.length, 0, 'no OTP row is created when WhatsApp is down');
});

test('wallet OTP send maps a "not linked" send failure to WHATSAPP_UNAVAILABLE and consumes the row', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  stubWhatsappFailing(t, 'WhatsApp is not linked. Open Notification Hub and connect the WhatsApp device first.');
  const res = mockRes();
  await selfCare.sendWalletOtp(sessionReq(USERNAME, PHONE), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.payload.code, 'WHATSAPP_UNAVAILABLE');
  assert.equal(res.payload.message, 'WhatsApp is temporarily unavailable. Please try again in a few minutes.');
  assert.doesNotMatch(JSON.stringify(res.payload), /Notification Hub/, 'admin-facing text never reaches the customer');
  assert.equal(fake.verifications.length, 1, 'the row was created before the send attempt');
  assert.ok(fake.verifications[0].consumed_at, 'the failed row is consumed so the code can never be used');
});

test('wallet OTP send consults the WhatsApp status before sending (connected path unchanged)', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  const sent = [];
  const statusCalls = [];
  t.mock.method(whatsappService, 'sendMessage', async (args) => { sent.push(args); return { success: true, messageId: 'test-wa' }; });
  t.mock.method(whatsappService, 'getStatusSnapshot', async () => { statusCalls.push(1); return { connected: true, status: 'connected' }; });
  const origRandomInt = crypto.randomInt;
  crypto.randomInt = () => Number(FIXED_CODE);
  try {
    const res = mockRes();
    await selfCare.sendWalletOtp(sessionReq(USERNAME, PHONE), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.message, 'Verification code sent to your WhatsApp.');
    assert.equal(statusCalls.length, 1, 'the status pre-check ran before the send');
    assert.equal(sent.length, 1);
    assert.equal(fake.verifications.length, 1);
  } finally { crypto.randomInt = origRandomInt; }
});

test('wallet OTP send enforces 3/hour and the 60s resend cooldown', async (t) => {
  const now = Date.now();
  const row = (id, createdAt) => ({
    id, customer_id: CUSTOMER_ID, channel: 'whatsapp', target: PHONE880,
    code_hash: 'hash' + id, verification_token_hash: null, token_expires_at: null,
    expires_at: new Date(now + 600000), attempts: 0, consumed_at: null, created_at: new Date(createdAt)
  });
  // 3 sends inside the hour: rate limited.
  const fakeFull = createControllerFake({ seedVerifications: [row(1, now - 5 * 60000), row(2, now - 10 * 60000), row(3, now - 20 * 60000)] });
  t.mock.method(db, 'query', fakeFull.fakeQuery);
  const sent = [];
  stubWhatsapp(t, sent);
  const limited = mockRes();
  await selfCare.sendWalletOtp(sessionReq(USERNAME, PHONE), limited);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.payload.code, 'VERIFICATION_RATE_LIMITED');
  assert.equal(typeof limited.payload.retryAfterSeconds, 'number');
  assert.ok(limited.payload.retryAfterSeconds > 0);
  assert.equal(sent.length, 0);
  // One recent send: cooldown (same fake, re-seeded so db.query stays mocked once).
  fakeFull.verifications.length = 0;
  fakeFull.verifications.push(row(1, now - 10000));
  const cooled = mockRes();
  await selfCare.sendWalletOtp(sessionReq(USERNAME, PHONE), cooled);
  assert.equal(cooled.statusCode, 429);
  assert.equal(cooled.payload.code, 'VERIFICATION_RATE_LIMITED');
  assert.ok(cooled.payload.retryAfterSeconds > 0 && cooled.payload.retryAfterSeconds <= 60);
  assert.equal(sent.length, 0);
});

test('wallet OTP verify rejects wrong codes, counts attempts down, and locks on the 5th', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  const sent = [];
  stubWhatsapp(t, sent);
  const origRandomInt = crypto.randomInt;
  crypto.randomInt = () => Number(FIXED_CODE);
  try {
    const sendRes = mockRes();
    await selfCare.sendWalletOtp(sessionReq(USERNAME, PHONE), sendRes);
    assert.equal(sendRes.statusCode, 200);
    for (let i = 0; i < 4; i++) {
      const res = mockRes();
      await selfCare.verifyWalletOtp({ ...sessionReq(USERNAME, PHONE), body: { code: '000000' } }, res);
      assert.equal(res.statusCode, 400);
      assert.equal(res.payload.attemptsRemaining, 4 - i);
      assert.equal(res.payload.message, 'Invalid code. Try again.');
    }
    const fifth = mockRes();
    await selfCare.verifyWalletOtp({ ...sessionReq(USERNAME, PHONE), body: { code: '000000' } }, fifth);
    assert.equal(fifth.statusCode, 400);
    assert.equal(fifth.payload.attemptsRemaining, 0);
    assert.equal(fifth.payload.message, 'Too many wrong attempts. Request a new code.');
    // Row consumed: even the right code no longer works.
    const after = mockRes();
    await selfCare.verifyWalletOtp({ ...sessionReq(USERNAME, PHONE), body: { code: FIXED_CODE } }, after);
    assert.equal(after.statusCode, 400);
    assert.equal(after.payload.message, 'Invalid or expired code.');
  } finally { crypto.randomInt = origRandomInt; }
});

test('wallet OTP verify rejects an expired code', async (t) => {
  const fake = createControllerFake({
    seedVerifications: [{
      id: 1, customer_id: CUSTOMER_ID, channel: 'whatsapp', target: PHONE880,
      code_hash: crypto.createHmac('sha256', process.env.OTP_HASH_SECRET).update('whatsapp:' + PHONE880 + ':' + FIXED_CODE).digest('hex'),
      verification_token_hash: null, token_expires_at: null,
      expires_at: new Date(Date.now() - 60000), attempts: 0, consumed_at: null,
      created_at: new Date(Date.now() - 11 * 60000)
    }]
  });
  t.mock.method(db, 'query', fake.fakeQuery);
  const res = mockRes();
  await selfCare.verifyWalletOtp({ ...sessionReq(USERNAME, PHONE), body: { code: FIXED_CODE } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.payload.message, 'Invalid or expired code.');
});

test('wallet OTP verify issues a single-use 30-minute token', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  const sent = [];
  stubWhatsapp(t, sent);
  const token = await issueWalletToken(fake, USERNAME, PHONE);
  assert.match(token, /^[0-9a-f]{64}$/);
  const row = fake.verifications[0];
  assert.equal(row.verification_token_hash, crypto.createHash('sha256').update(token).digest('hex'));
  assert.ok(new Date(row.token_expires_at).getTime() - Date.now() > 29 * 60 * 1000);
});

// ---------------------------------------------------------------------------
// (4) Top-up controller: OTP gate + method/channel mapping
// ---------------------------------------------------------------------------

test('top-up without a verification token is rejected with 401 OTP_REQUIRED', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  const res = mockRes();
  await selfCare.topupWallet({ ...sessionReq(USERNAME, PHONE), body: { trxId: '76TEST001', amount: 3350 } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.payload.code, 'OTP_REQUIRED');
  assert.equal(res.payload.message, 'Verify your WhatsApp number first. Send the code and enter it before topping up.');
});

test('a token issued for another customer is rejected with 401 OTP_REQUIRED', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  const sent = [];
  stubWhatsapp(t, sent);
  const otherToken = await issueWalletToken(fake, USERNAME2, PHONE2);
  const res = mockRes();
  await selfCare.topupWallet({ ...sessionReq(USERNAME, PHONE), body: { trxId: '76TEST001', amount: 3350, method: 'nagad', channel: 'cash_in', verificationToken: otherToken } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.payload.code, 'OTP_REQUIRED');
});

test('a consumed token cannot be reused for a second top-up', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  const sent = [];
  stubWhatsapp(t, sent);
  const token = await issueWalletToken(fake, USERNAME, PHONE);
  const txDb = createFakeDb({
    balanceCents: 0,
    tx: { id: 7001, trx_id: 'SMTEST001', amount: '500.00', service_type: 'pppoe', reference_user: USERNAME, matched_username: null, sender_phone: PHONE, raw_sms: SEND_MONEY_SMS }
  });
  t.mock.method(db, 'withTransaction', txDb.withTransaction);
  const first = mockRes();
  await selfCare.topupWallet({ ...sessionReq(USERNAME, PHONE), body: { trxId: 'SMTEST001', amount: 500, method: 'bkash', channel: 'send_money', verificationToken: token } }, first);
  assert.equal(first.statusCode, 200);
  assert.equal(first.payload.success, true);
  assert.equal(first.payload.balance, 500);
  const second = mockRes();
  await selfCare.topupWallet({ ...sessionReq(USERNAME, PHONE), body: { trxId: 'SMTEST001', amount: 500, method: 'bkash', channel: 'send_money', verificationToken: token } }, second);
  assert.equal(second.statusCode, 401);
  assert.equal(second.payload.code, 'OTP_REQUIRED');
  assert.equal(txDb.state.ledger.length, 1, 'the replay must not credit a second time');
});

test('Send Money still works through the new method/channel params', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  const sent = [];
  stubWhatsapp(t, sent);
  const token = await issueWalletToken(fake, USERNAME, PHONE);
  const txDb = createFakeDb({
    balanceCents: 0,
    tx: { id: 7001, trx_id: 'SMTEST001', amount: '500.00', service_type: 'pppoe', reference_user: USERNAME, matched_username: null, sender_phone: PHONE, raw_sms: SEND_MONEY_SMS }
  });
  t.mock.method(db, 'withTransaction', txDb.withTransaction);
  const res = mockRes();
  await selfCare.topupWallet({ ...sessionReq(USERNAME, PHONE), body: { trxId: 'SMTEST001', amount: 500, method: 'bkash', channel: 'send_money', verificationToken: token } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.pending, false);
  assert.equal(res.payload.replayed, false);
  assert.equal(res.payload.balance, 500);
  assert.equal(res.payload.amount, 500);
  assert.ok(res.payload.ledgerId);
  assert.equal(txDb.state.ledger.length, 1);
  assert.equal(txDb.state.verifiedTx.status, 'PAID');
});

test('backward compat: no method/channel tops up as Send Money, and method send_money is honoured as the channel', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  const sent = [];
  stubWhatsapp(t, sent);
  const txDb = createFakeDb({
    balanceCents: 0,
    tx: { id: 7001, trx_id: 'SMTEST002', amount: '500.00', service_type: 'pppoe', reference_user: USERNAME, matched_username: null, sender_phone: PHONE, raw_sms: SEND_MONEY_SMS }
  });
  t.mock.method(db, 'withTransaction', txDb.withTransaction);
  const token1 = await issueWalletToken(fake, USERNAME, PHONE);
  const plain = mockRes();
  await selfCare.topupWallet({ ...sessionReq(USERNAME, PHONE), body: { trxId: 'SMTEST002', amount: 500, verificationToken: token1 } }, plain);
  assert.equal(plain.statusCode, 200, JSON.stringify(plain.payload));
  assert.equal(plain.payload.balance, 500);
  txDb.state.sms = { id: 7002, trx_id: 'SMTEST003', amount: '500.00', service_type: 'pppoe', reference_user: USERNAME, matched_username: null, sender_phone: PHONE, raw_sms: SEND_MONEY_SMS, claimed_at: null, transaction_id: null };
  txDb.state.verifiedTx = null;
  // Age the first OTP row past the 60s resend cooldown so the second send is allowed.
  fake.verifications.forEach((v) => { v.created_at = new Date(Date.now() - 61000); });
  const token2 = await issueWalletToken(fake, USERNAME, PHONE);
  const legacy = mockRes();
  await selfCare.topupWallet({ ...sessionReq(USERNAME, PHONE), body: { trxId: 'SMTEST003', amount: 500, method: 'send_money', verificationToken: token2 } }, legacy);
  assert.equal(legacy.statusCode, 200, JSON.stringify(legacy.payload));
  assert.equal(legacy.payload.balance, 1000);
  assert.equal(txDb.state.ledger.length, 2);
});

test('Cash In credits on a Nagad Cash In SMS record (controller level)', async (t) => {
  const fake = createControllerFake();
  t.mock.method(db, 'query', fake.fakeQuery);
  const sent = [];
  stubWhatsapp(t, sent);
  const token = await issueWalletToken(fake, USERNAME, PHONE);
  const txDb = createFakeDb({ balanceCents: 0, tx: cashInTx() });
  t.mock.method(db, 'withTransaction', txDb.withTransaction);
  const res = mockRes();
  await selfCare.topupWallet({ ...sessionReq(USERNAME, PHONE), body: { trxId: '76TEST001', amount: 3350, method: 'nagad', channel: 'cash_in', verificationToken: token } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.pending, false);
  assert.equal(res.payload.balance, 3350);
  assert.equal(txDb.state.ledger.length, 1);
  assert.equal(txDb.state.ledger[0].type, 'topup');
  assert.equal(txDb.state.verifiedTx.status, 'PAID');
});

// ---------------------------------------------------------------------------
// (5) Cash In service: credit, rejection, replay, pending
// ---------------------------------------------------------------------------

test('Cash In credits on a bKash Cash In SMS record', async (t) => {
  const fake = createFakeDb({
    balanceCents: 0,
    tx: { id: 7001, trx_id: 'BKTEST001', amount: '500.00', service_type: 'pppoe', reference_user: null, matched_username: null, sender_phone: PHONE, raw_sms: BKASH_CASHIN_SMS }
  });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  const result = await wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: ' bktest001 ', amount: 500, method: 'bkash', createdBy: 'self-care:' + USERNAME });
  assert.equal(result.replayed, false);
  assert.equal(result.balanceAfter, 500);
  assert.equal(result.amount, 500);
  assert.equal(fake.state.balances.get(CUSTOMER_ID), 50000);
  assert.equal(fake.state.ledger.length, 1);
  assert.equal(fake.state.ledger[0].reference_trx_id, 'BKTEST001');
  assert.equal(fake.state.verifiedTx.status, 'PAID');
  assert.ok(fake.state.sms.claimed_at, 'the SMS row is marked claimed');
});

test('Cash In with the wrong amount is rejected with TRX_AMOUNT_MISMATCH', async (t) => {
  const fake = createFakeDb({ balanceCents: 0, tx: cashInTx() });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  await assert.rejects(
    () => wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: '76TEST001', amount: 3000, method: 'nagad', createdBy: 'self-care:' + USERNAME }),
    (e) => e.code === 'TRX_AMOUNT_MISMATCH'
  );
  assert.equal(fake.state.balances.get(CUSTOMER_ID), 0);
  assert.equal(fake.state.ledger.length, 0);
  assert.equal(fake.state.sms.claimed_at, null, 'a rejected claim leaves the SMS unclaimed');
  assert.equal(fake.state.verifiedTx, null, 'a rejected claim creates no transactions row');
});

test('a Send Money record submitted as Cash In is rejected with TRX_NOT_ELIGIBLE', async (t) => {
  const fake = createFakeDb({
    balanceCents: 0,
    tx: { id: 7001, trx_id: 'SMTEST001', amount: '500.00', service_type: 'pppoe', reference_user: USERNAME, matched_username: null, sender_phone: PHONE, raw_sms: SEND_MONEY_SMS }
  });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  await assert.rejects(
    () => wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: 'SMTEST001', amount: 500, method: 'bkash', createdBy: 'self-care:' + USERNAME }),
    (e) => e.code === 'TRX_NOT_ELIGIBLE' && /Send Money/.test(e.message)
  );
  assert.equal(fake.state.balances.get(CUSTOMER_ID), 0);
  assert.equal(fake.state.ledger.length, 0);
  assert.equal(fake.state.sms.claimed_at, null, 'a rejected claim leaves the SMS unclaimed');
  assert.equal(fake.state.verifiedTx, null, 'a rejected claim creates no transactions row');
});

test('a Cash In record linked to another customer by reference is rejected', async (t) => {
  const fake = createFakeDb({
    balanceCents: 0,
    tx: cashInTx({ trx_id: 'BKTEST001', amount: '500.00', reference_user: 'someone-else', raw_sms: BKASH_CASHIN_SMS })
  });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  await assert.rejects(
    () => wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: 'BKTEST001', amount: 500, method: 'bkash', createdBy: 'self-care:' + USERNAME }),
    (e) => e.code === 'TRX_NOT_ELIGIBLE'
  );
  assert.equal(fake.state.ledger.length, 0);
});

test('an SMS that does not clearly say Cash In is never credited as Cash In', async (t) => {
  const fake = createFakeDb({
    balanceCents: 0,
    tx: { id: 7001, trx_id: 'UNKTEST01', amount: '500.00', service_type: 'pppoe', reference_user: null, matched_username: null, sender_phone: PHONE, raw_sms: UNKNOWN_SMS }
  });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  await assert.rejects(
    () => wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: 'UNKTEST01', amount: 500, method: 'bkash', createdBy: 'self-care:' + USERNAME }),
    (e) => e.code === 'TRX_NOT_ELIGIBLE'
  );
  assert.equal(fake.state.balances.get(CUSTOMER_ID), 0);
  assert.equal(fake.state.ledger.length, 0);
});

test('duplicate Cash In TrxID replays instead of double-crediting', async (t) => {
  const fake = createFakeDb({ balanceCents: 0, tx: cashInTx() });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  const first = await wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: '76TEST001', amount: 3350, method: 'nagad', createdBy: 'self-care:' + USERNAME });
  assert.equal(first.replayed, false);
  assert.equal(first.balanceAfter, 3350);
  const second = await wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: '76TEST001', amount: 3350, method: 'nagad', createdBy: 'self-care:' + USERNAME });
  assert.equal(second.replayed, true);
  assert.equal(second.ledgerId, first.ledgerId);
  assert.equal(second.balanceAfter, 3350);
  assert.equal(fake.state.ledger.length, 1);
  assert.equal(fake.state.balances.get(CUSTOMER_ID), 335000);
});

test('a Cash In TrxID absent from the SMS logs creates a pending request and credits nothing', async (t) => {
  const fake = createFakeDb({ balanceCents: 0, tx: null });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  const result = await wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: '76TEST002', amount: 1200, method: 'nagad', createdBy: 'self-care:' + USERNAME });
  assert.equal(result.pending, true);
  assert.equal(result.requestId, 1);
  assert.equal(result.trxId, '76TEST002');
  assert.equal(result.amount, 1200);
  assert.equal(result.method, 'nagad');
  assert.equal(result.channel, 'cash_in');
  assert.equal(fake.state.balances.get(CUSTOMER_ID), 0);
  assert.equal(fake.state.ledger.length, 0);
  assert.equal(fake.state.requests.length, 1);
  assert.equal(fake.state.requests[0].status, 'pending');
});

test('a second pending insert for the same TrxID returns the existing request', async (t) => {
  const fake = createFakeDb({ balanceCents: 0, tx: null });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  const first = await wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: '76TEST002', amount: 1200, method: 'nagad', createdBy: 'self-care:' + USERNAME });
  const second = await wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: '76TEST002', amount: 1200, method: 'nagad', createdBy: 'self-care:' + USERNAME });
  assert.equal(first.pending, true);
  assert.equal(second.pending, true);
  assert.equal(second.requestId, first.requestId);
  assert.equal(fake.state.requests.length, 1);
});

test('a pending request for another customer blocks with TRX_ALREADY_USED', async (t) => {
  const fake = createFakeDb({ balanceCents: 0, tx: null });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  const first = await wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: '76TEST002', amount: 1200, method: 'nagad', createdBy: 'self-care:' + USERNAME });
  assert.equal(first.pending, true);
  await assert.rejects(
    () => wallet.topupWithCashIn({ customerId: CUSTOMER2_ID, trxId: '76TEST002', amount: 1200, method: 'nagad', createdBy: 'self-care:' + USERNAME2 }),
    (e) => e.code === 'TRX_ALREADY_USED'
  );
  assert.equal(fake.state.requests.length, 1);
  assert.equal(fake.state.balances.get(CUSTOMER2_ID), 0);
});

test('a pending request with no valid MFS method is rejected with INVALID_METHOD', async (t) => {
  const fake = createFakeDb({ balanceCents: 0, tx: null });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  await assert.rejects(
    () => wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: '76TEST002', amount: 1200, method: null, createdBy: 'self-care:' + USERNAME }),
    (e) => e.code === 'INVALID_METHOD'
  );
  await assert.rejects(
    () => wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: '76TEST002', amount: 1200, method: 'rocket', createdBy: 'self-care:' + USERNAME }),
    (e) => e.code === 'INVALID_METHOD'
  );
  assert.equal(fake.state.requests.length, 0);
});

// ---------------------------------------------------------------------------
// (6) Admin approve / reject
// ---------------------------------------------------------------------------

test('admin approve credits exactly once and a second approve is 409', async (t) => {
  const fake = createFakeDb({
    balanceCents: 0,
    tx: null,
    requests: [{ id: 1, customer_id: CUSTOMER_ID, trx_id: '76TEST002', amount: '1200.00', method: 'nagad', channel: 'cash_in', status: 'pending' }]
  });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  const result = await wallet.approveTopupRequest({ customerId: CUSTOMER_ID, requestId: 1, adminId: 'admin' });
  assert.equal(result.replayed, false);
  assert.equal(result.balanceAfter, 1200);
  assert.equal(result.amount, 1200);
  assert.equal(result.trxId, '76TEST002');
  assert.ok(result.ledgerId);
  assert.equal(fake.state.balances.get(CUSTOMER_ID), 120000);
  assert.equal(fake.state.ledger.length, 1);
  assert.equal(fake.state.ledger[0].reference_trx_id, '76TEST002');
  assert.equal(fake.state.ledger[0].idempotency_key, 'topup-request-1');
  assert.equal(fake.state.requests[0].status, 'approved');
  await assert.rejects(
    () => wallet.approveTopupRequest({ customerId: CUSTOMER_ID, requestId: 1, adminId: 'admin' }),
    (e) => e.code === 'TOPUP_REQUEST_NOT_PENDING'
  );
  assert.equal(fake.state.ledger.length, 1);
  assert.equal(fake.state.balances.get(CUSTOMER_ID), 120000);
});

test('admin approve marks an arrived TrxID used/PAID so it cannot be claimed again', async (t) => {
  const fake = createFakeDb({
    balanceCents: 0,
    tx: null,
    requests: [{ id: 1, customer_id: CUSTOMER_ID, trx_id: '76TEST001', amount: '3350.00', method: 'nagad', channel: 'cash_in', status: 'pending' }]
  });
  t.mock.method(db, 'withTransaction', fake.withTransaction);
  // The TrxID arrives in the SMS logs between the request and the approval.
  fake.state.sms = { ...cashInTx({ channel: 'nagad' }), claimed_at: null, transaction_id: null };
  const result = await wallet.approveTopupRequest({ customerId: CUSTOMER_ID, requestId: 1, adminId: 'admin' });
  assert.equal(result.balanceAfter, 3350);
  assert.ok(fake.state.sms.claimed_at, 'the arrived SMS row is marked claimed');
  assert.equal(fake.state.sms.transaction_id, 8001, 'the SMS row links to the verified PAID row');
  assert.equal(fake.state.verifiedTx.status, 'PAID');
  // A later top-up with the same TrxID replays the ledger row, never credits twice.
  const replay = await wallet.topupWithCashIn({ customerId: CUSTOMER_ID, trxId: '76TEST001', amount: 3350, method: 'nagad', createdBy: 'self-care:' + USERNAME });
  assert.equal(replay.replayed, true);
  assert.equal(replay.ledgerId, result.ledgerId);
  assert.equal(fake.state.ledger.length, 1);
  assert.equal(fake.state.balances.get(CUSTOMER_ID), 335000);
});

// Admin handler fake: resolveCustomer360 queries + reject UPDATE + audit log.
function createAdminFake({ requests }) {
  const state = { requests: requests.map((r) => ({ ...r })), audit: [] };
  const row360 = {
    id: CUSTOMER_ID, username: USERNAME, full_name: 'Wallet Test User', phone: PHONE,
    whatsapp_phone: PHONE, email: null, telegram_link: null, facebook_link: null,
    alternative_phone: null, nid: null, photo_url: null, nid_front_url: null, nid_back_url: null,
    phone_verified_at: null, email_verified_at: null, installation_address: null,
    area_zone: null, connection_date: null, package_name: 'Test 45 Mbps', profile: 'test-45',
    expiration_date: null, status: 'active', distribution_box: null, fiber_box: null,
    router_mac: null, fiber_drop_core: null, onu_serial: null, remarks: null,
    password: null, remote_address: null, billing_cycle: 'monthly',
    billing_duration_days: null, billing_expiry_override: false, billing_status: 'unpaid',
    last_disconnect_reason: null, monthly_bill: 500, latitude: null, longitude: null,
    location_url: null, pop_id: null, wallet_balance: '0.00', last_seen_at: null
  };
  async function fakeQuery(sql, params = []) {
    const s = String(sql);
    if (s.includes('SELECT * FROM customers WHERE (id::text=$1')) return { rows: [{ ...row360 }] };
    if (s.includes('FROM pppoe_users WHERE LOWER(username)=LOWER($1) LIMIT 1')) return { rows: [] };
    if (s.includes('FROM pppoe_live_sessions')) return { rows: [] };
    if (s.includes('FROM packages ORDER BY price ASC')) return { rows: [] };
    if (s.includes('FROM transactions WHERE LOWER(COALESCE(matched_username')) return { rows: [] };
    if (s.includes('SELECT caller_id FROM pppoe_users')) return { rows: [] };
    if (s.includes('FROM customer_wallet_transactions WHERE customer_id=$1 ORDER BY created_at DESC')) return { rows: [] };
    if (s.includes("UPDATE wallet_topup_requests SET status='rejected'")) {
      const row = state.requests.find((r) => r.id === Number(params[2]) && r.customer_id === Number(params[3]) && r.status === 'pending');
      if (!row) return { rows: [] };
      row.status = 'rejected';
      row.reviewed_at = new Date();
      row.note = params[1];
      return { rows: [{ id: row.id, trx_id: row.trx_id, amount: row.amount }] };
    }
    if (s.includes('INSERT INTO audit_logs')) {
      state.audit.push({ action: params[2], details: params[3] });
      return { rows: [] };
    }
    return { rows: [] };
  }
  return { state, fakeQuery };
}

function adminReq(overrides) {
  return {
    params: { id: String(CUSTOMER_ID), requestId: '1' },
    body: {},
    tenantScope: { global: true },
    session: { adminUser: 'admin' },
    headers: {},
    ip: '127.0.0.1',
    ...(overrides || {})
  };
}

test('admin approve handler returns the credit and writes the audit log', async (t) => {
  const adminFake = createAdminFake({
    requests: [{ id: 1, customer_id: CUSTOMER_ID, trx_id: '76TEST002', amount: '1200.00', method: 'nagad', channel: 'cash_in', status: 'pending' }]
  });
  t.mock.method(db, 'query', adminFake.fakeQuery);
  const txDb = createFakeDb({
    balanceCents: 0,
    tx: null,
    requests: [{ id: 1, customer_id: CUSTOMER_ID, trx_id: '76TEST002', amount: '1200.00', method: 'nagad', channel: 'cash_in', status: 'pending' }]
  });
  t.mock.method(db, 'withTransaction', txDb.withTransaction);
  const res = mockRes();
  const tenantContext = require('../services/tenantContext');
  await tenantContext.run(1, () => customerController.approveTopupRequest(adminReq(), res));
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.balance, 1200);
  assert.equal(res.payload.amount, 1200);
  assert.ok(res.payload.ledgerId);
  assert.equal(txDb.state.requests[0].status, 'approved');
  assert.equal(adminFake.state.audit.length, 1);
  assert.equal(adminFake.state.audit[0].action, 'WALLET_TOPUP_APPROVE');
});

test('admin reject handler rejects a pending request and a second reject is 409', async (t) => {
  const adminFake = createAdminFake({
    requests: [{ id: 1, customer_id: CUSTOMER_ID, trx_id: '76TEST002', amount: '1200.00', method: 'nagad', channel: 'cash_in', status: 'pending' }]
  });
  t.mock.method(db, 'query', adminFake.fakeQuery);
  const first = mockRes();
  const tenantContext = require('../services/tenantContext');
  await tenantContext.run(1, () => customerController.rejectTopupRequest(adminReq({ body: { note: 'Not our number' } }), first));
  assert.equal(first.statusCode, 200, JSON.stringify(first.payload));
  assert.equal(first.payload.success, true);
  assert.equal(adminFake.state.requests[0].status, 'rejected');
  assert.equal(adminFake.state.requests[0].note, 'Not our number');
  assert.equal(adminFake.state.audit.length, 1);
  assert.equal(adminFake.state.audit[0].action, 'WALLET_TOPUP_REJECT');
  const second = mockRes();
  await tenantContext.run(1, () => customerController.rejectTopupRequest(adminReq({ body: { note: 'Again' } }), second));
  assert.equal(second.statusCode, 409);
  assert.equal(second.payload.code, 'TOPUP_REQUEST_NOT_PENDING');
});

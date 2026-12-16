'use strict';
// Customer Wallet System — service layer (foundation).
//
// Money is NUMERIC(12,2) decimal taka in the database. Amounts are carried as
// integer cents inside this service (moneyCents) and written back as 'x.yy'
// decimal strings so no float rounding ever reaches PostgreSQL. Ledger amounts
// are ALWAYS positive; the `type` indicates direction ('topup' / 'admin_credit'
// add, 'renewal_debit' / 'admin_debit' subtract) — same convention as the
// reseller finance ledger. The ledger is append-only (BEFORE UPDATE OR DELETE
// trigger) and is financial history: it must never be deleted.
//
// Concurrency: every mutating operation runs in ONE db.withTransaction, takes
// pg_advisory_xact_lock(hashtext(key)) for its idempotency/TrxID key, locks the
// customer row FOR UPDATE first, then any transactions row FOR UPDATE, and
// applies the balance change with a conditional UPDATE whose rowCount is
// checked — so two concurrent debits cannot both succeed on the same balance.
//
// HTTP mapping for controllers (later work; the service only throws .code):
//   MIN_TOPUP -> 400, INVALID_AMOUNT -> 400, INVALID_TYPE -> 400,
//   NOTE_REQUIRED -> 400, INVALID_IDEMPOTENCY_KEY -> 400,
//   TRX_AMOUNT_MISMATCH -> 400, NO_PLAN_PRICE -> 400,
//   TRX_NOT_FOUND -> 404, TRX_REFERENCE_MISMATCH -> 403,
//   TRX_ALREADY_USED -> 409, TRX_NOT_ELIGIBLE -> 409,
//   INSUFFICIENT_BALANCE -> 409, ROUTER_PROVISIONING_PENDING -> 503,
//   WALLET_NOT_FOUND -> 404, INVALID_METHOD -> 400, TOPUP_REQUEST_NOT_FOUND -> 404,
//   TOPUP_REQUEST_NOT_PENDING -> 409.

const crypto = require('crypto');
const db = require('../db');
const { logAuditAction } = require('../utils/auditLogger');
const { classifyPaymentKind } = require('./paymentWebhookParser');
const rawSms = require('./rawSmsInbox');

const MIN_TOPUP = 100;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,120}$/;

function walletError(code, message) {
  return Object.assign(new Error(message), { code });
}

function moneyCents(v) {
  return Math.round(Number(v) * 100);
}

function hasAtMostTwoDecimals(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return false;
  return Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
}

function centsToDecimal(cents) {
  const negative = cents < 0;
  const absolute = Math.abs(cents);
  return (negative ? '-' : '') + Math.floor(absolute / 100) + '.' + String(absolute % 100).padStart(2, '0');
}

function validateTopupAmount(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0 || !hasAtMostTwoDecimals(n)) {
    throw walletError('INVALID_AMOUNT', 'Top-up amount must be a positive value with at most two decimal places.');
  }
  if (n < MIN_TOPUP) {
    throw walletError('MIN_TOPUP', 'Minimum wallet top-up is ৳' + MIN_TOPUP + '.');
  }
  return n;
}

function validateIdempotencyKey(value) {
  const key = String(value ?? '').trim();
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    throw walletError('INVALID_IDEMPOTENCY_KEY', 'Idempotency key must be 8-120 characters (letters, digits, . _ : -).');
  }
  return key;
}

function rowToHistory(row) {
  return {
    id: row.id,
    type: row.type,
    amount: Number(row.amount),
    balanceAfter: Number(row.balance_after),
    referenceTrxId: row.reference_trx_id || null,
    note: row.note || null,
    createdBy: row.created_by || null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
  };
}

async function getBalance(customerId) {
  const result = await db.query(
    'SELECT id, wallet_balance FROM customers WHERE id=$1 LIMIT 1',
    [customerId]
  );
  const row = result.rows && result.rows[0];
  if (!row) throw walletError('WALLET_NOT_FOUND', 'Customer was not found.');
  return { balance: Number(row.wallet_balance), currency: 'BDT' };
}

async function getHistory(customerId, limit = 50) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const result = await db.query(
    'SELECT id, type, amount, balance_after, reference_trx_id, note, created_by, created_at ' +
    'FROM customer_wallet_transactions WHERE customer_id=$1 ORDER BY created_at DESC, id DESC LIMIT $2',
    [customerId, safeLimit]
  );
  return (result.rows || []).map(rowToHistory);
}

async function getWallet(customerId) {
  const { balance } = await getBalance(customerId);
  const history = await getHistory(customerId, 50);
  return { balance, currency: 'BDT', history };
}

// Locked-row helpers: the caller must already hold the customer row FOR UPDATE
// and pass its balance in integer cents. The conditional UPDATE re-checks the
// locked balance so a concurrent change can never slip through silently.
async function postCredit(client, { customerId, lockedBalanceCents, amountCentsValue, type, referenceTrxId, note, createdBy, idempotencyKey }) {
  const balanceAfterCents = lockedBalanceCents + amountCentsValue;
  const balanceAfterText = centsToDecimal(balanceAfterCents);
  const updated = await client.query(
    'UPDATE customers SET wallet_balance=$1::numeric WHERE id=$2 AND wallet_balance=$3::numeric RETURNING wallet_balance',
    [balanceAfterText, customerId, centsToDecimal(lockedBalanceCents)]
  );
  if (updated.rowCount !== 1) {
    throw walletError('WALLET_UPDATE_FAILED', 'Wallet balance could not be updated.');
  }
  const ledger = await client.query(
    'INSERT INTO customer_wallet_transactions ' +
    '(customer_id, type, amount, balance_after, reference_trx_id, note, created_by, idempotency_key) ' +
    'VALUES ($1, $2, $3::numeric, $4::numeric, $5, $6, $7, $8) RETURNING id',
    [customerId, type, centsToDecimal(amountCentsValue), balanceAfterText, referenceTrxId || null, note || null, createdBy || null, idempotencyKey || null]
  );
  if (ledger.rowCount !== 1) {
    throw walletError('LEDGER_POST_FAILED', 'Wallet ledger entry could not be recorded.');
  }
  return { ledgerId: ledger.rows[0].id, balanceAfter: balanceAfterCents / 100 };
}

async function postDebit(client, { customerId, lockedBalanceCents, amountCentsValue, type, referenceTrxId, note, createdBy, idempotencyKey }) {
  if (lockedBalanceCents < amountCentsValue) {
    throw walletError('INSUFFICIENT_BALANCE', 'Insufficient wallet balance.');
  }
  const balanceAfterCents = lockedBalanceCents - amountCentsValue;
  const balanceAfterText = centsToDecimal(balanceAfterCents);
  const updated = await client.query(
    'UPDATE customers SET wallet_balance=$1::numeric WHERE id=$2 AND wallet_balance=$3::numeric AND wallet_balance >= $4::numeric RETURNING wallet_balance',
    [balanceAfterText, customerId, centsToDecimal(lockedBalanceCents), centsToDecimal(amountCentsValue)]
  );
  if (updated.rowCount !== 1) {
    throw walletError('INSUFFICIENT_BALANCE', 'Insufficient wallet balance.');
  }
  const ledger = await client.query(
    'INSERT INTO customer_wallet_transactions ' +
    '(customer_id, type, amount, balance_after, reference_trx_id, note, created_by, idempotency_key) ' +
    'VALUES ($1, $2, $3::numeric, $4::numeric, $5, $6, $7, $8) RETURNING id',
    [customerId, type, centsToDecimal(amountCentsValue), balanceAfterText, referenceTrxId || null, note || null, createdBy || null, idempotencyKey || null]
  );
  if (ledger.rowCount !== 1) {
    throw walletError('LEDGER_POST_FAILED', 'Wallet ledger entry could not be recorded.');
  }
  return { ledgerId: ledger.rows[0].id, balanceAfter: balanceAfterCents / 100 };
}

async function topupWithTrx({ customerId, trxId, amount, createdBy }) {
  const normalizedTrx = String(trxId ?? '').trim().toUpperCase();
  if (!normalizedTrx) {
    throw walletError('TRX_NOT_FOUND', 'A TrxID is required for a wallet top-up.');
  }
  return db.withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['wallet:topup:' + normalizedTrx]);
    // (a) Lock the customer row FIRST (deadlock safety: customer, then transactions).
    const customerResult = await client.query(
      'SELECT id, username, phone, wallet_balance FROM customers WHERE id=$1 LIMIT 1 FOR UPDATE',
      [customerId]
    );
    const customer = customerResult.rows && customerResult.rows[0];
    if (!customer) throw walletError('WALLET_NOT_FOUND', 'Customer was not found.');
    // (b) Validate the amount.
    validateTopupAmount(amount);
    if (moneyCents(amount) < 10000) {
      throw walletError('MIN_TOPUP', 'Minimum wallet top-up is ৳' + MIN_TOPUP + '.');
    }
    // (c) Replay check FIRST: an existing ledger row for this TrxID means this
    // top-up was already credited — return it without touching transactions.
    const replay = await client.query(
      'SELECT id, customer_id, amount, balance_after FROM customer_wallet_transactions WHERE reference_trx_id=$1 LIMIT 1',
      [normalizedTrx]
    );
    if (replay.rows && replay.rows.length) {
      const existing = replay.rows[0];
      if (Number(existing.customer_id) !== Number(customer.id)) {
        throw walletError('TRX_ALREADY_USED', 'This TrxID was already used for another customer.');
      }
      return {
        replayed: true,
        balanceAfter: Number(customer.wallet_balance),
        ledgerId: existing.id,
        amount: Number(existing.amount)
      };
    }
    // (d) Load the raw-SMS row, locked. The inbox is the claimable record;
    // a transactions row is created only once the claim succeeds below.
    const tx = await rawSms.findByTrxIdForUpdate(client.query, normalizedTrx);
    if (!tx) throw walletError('TRX_NOT_FOUND', 'No payment was found for this TrxID.');
    if (tx.claimed_at) {
      throw walletError('TRX_ALREADY_USED', 'This TrxID was already used.');
    }
    // (e) Only PPPoE payments can top up a customer wallet.
    if (tx.service_type && String(tx.service_type).trim() !== 'pppoe') {
      throw walletError('TRX_NOT_ELIGIBLE', 'This payment cannot be used for a wallet top-up.');
    }
    // (f) Reference check: reference_user must match the username or customer
    // ID. Phone alone never links.
    const reference = String(tx.reference_user ?? '').trim().toLowerCase();
    const usernameLower = String(customer.username).trim().toLowerCase();
    if (reference !== usernameLower && reference !== String(customer.id)) {
      throw walletError('TRX_REFERENCE_MISMATCH', 'This TrxID is not linked to this customer.');
    }
    // (g) Amount must match the payment exactly.
    if (moneyCents(tx.amount) !== moneyCents(amount)) {
      throw walletError('TRX_AMOUNT_MISMATCH', 'Top-up amount does not match the payment amount.');
    }
    // (h) Atomic claim on the raw-SMS row (same pattern as
    // paymentController.manualMatch, adapted to the inbox claim flag).
    const claimed = await rawSms.claimSms(client.query, { id: tx.id, claimedBy: customer.username, claimFlow: 'wallet' });
    if (!claimed) {
      throw walletError('TRX_ALREADY_USED', 'This TrxID was already used.');
    }
    // (i) Create the verified transactions row, then credit the wallet
    // (locked insert + conditional update). Any failure rolls the claim
    // and the row back together: no half-created payment survives.
    const verifiedTx = await rawSms.createVerifiedTransaction(client.query, {
      sms: tx, matchedUsername: customer.username, claimedBy: customer.username, claimFlow: 'wallet', serviceType: 'pppoe'
    });
    if (!verifiedTx) throw walletError('TRX_ALREADY_USED', 'This TrxID was already used.');
    await rawSms.linkSmsToTransaction(client.query, { id: tx.id, transactionId: verifiedTx.id });
    const credited = await postCredit(client, {
      customerId: customer.id,
      lockedBalanceCents: moneyCents(customer.wallet_balance),
      amountCentsValue: moneyCents(amount),
      type: 'topup',
      referenceTrxId: normalizedTrx,
      note: 'Wallet top-up via TrxID ' + normalizedTrx,
      createdBy: createdBy || null,
      idempotencyKey: null
    });
    // (j) Finalize the payment as PAID. No router call, no email.
    await client.query(
      "UPDATE transactions SET status='PAID', used=true, needs_reconciliation=false WHERE id=$1 AND status='processing'",
      [verifiedTx.id]
    );
    return { replayed: false, balanceAfter: credited.balanceAfter, ledgerId: credited.ledgerId, amount: Number(amount) };
  });
}

// Cash In wallet top-up (SSLCommerz-style checkout modal).
//
// A Cash In payment carries NO Reference linking it to a customer: the SMS
// only proves money arrived at the MFS wallet. So the credit is gated on
// three things, not on a Reference: (1) the caller already passed the
// WhatsApp OTP check in the controller, (2) the TrxID exists in the SMS
// logs as a Cash In payment, (3) the amount matches exactly. A Send Money
// payment must NEVER be claimed through this path — it always carries a
// Reference and belongs to the Send Money (topupWithTrx) path.
//
// When the TrxID has not arrived in the SMS logs yet, nothing is credited:
// a pending wallet_topup_requests row is created instead and an admin
// approves it later (approveTopupRequest). Never invent a transactions row.
async function topupWithCashIn({ customerId, trxId, amount, method, createdBy }) {
  const normalizedTrx = String(trxId ?? '').trim().toUpperCase();
  if (!normalizedTrx) {
    throw walletError('TRX_NOT_FOUND', 'A TrxID is required for a wallet top-up.');
  }
  const normalizedMethod = String(method ?? '').trim().toLowerCase();
  return db.withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['wallet:topup:' + normalizedTrx]);
    // (a) Lock the customer row FIRST (deadlock safety: customer, then transactions).
    const customerResult = await client.query(
      'SELECT id, username, phone, wallet_balance FROM customers WHERE id=$1 LIMIT 1 FOR UPDATE',
      [customerId]
    );
    const customer = customerResult.rows && customerResult.rows[0];
    if (!customer) throw walletError('WALLET_NOT_FOUND', 'Customer was not found.');
    // (b) Validate the amount.
    validateTopupAmount(amount);
    if (moneyCents(amount) < 10000) {
      throw walletError('MIN_TOPUP', 'Minimum wallet top-up is ৳' + MIN_TOPUP + '.');
    }
    // (c) Replay check FIRST: an existing ledger row for this TrxID means this
    // top-up was already credited — return it without touching transactions.
    const replay = await client.query(
      'SELECT id, customer_id, amount, balance_after FROM customer_wallet_transactions WHERE reference_trx_id=$1 LIMIT 1',
      [normalizedTrx]
    );
    if (replay.rows && replay.rows.length) {
      const existing = replay.rows[0];
      if (Number(existing.customer_id) !== Number(customer.id)) {
        throw walletError('TRX_ALREADY_USED', 'This TrxID was already used for another customer.');
      }
      return {
        replayed: true,
        balanceAfter: Number(customer.wallet_balance),
        ledgerId: existing.id,
        amount: Number(existing.amount)
      };
    }
    // (d) Load the raw-SMS row, locked. The inbox is the claimable record;
    // a transactions row is created only once the claim succeeds below.
    const tx = await rawSms.findByTrxIdForUpdate(client.query, normalizedTrx);
    if (tx) {
      if (tx.claimed_at) {
        throw walletError('TRX_ALREADY_USED', 'This TrxID was already used.');
      }
      // Only PPPoE payments can top up a customer wallet.
      if (tx.service_type && String(tx.service_type).trim() !== 'pppoe') {
        throw walletError('TRX_NOT_ELIGIBLE', 'This payment cannot be used for a wallet top-up.');
      }
      const kind = classifyPaymentKind(tx.raw_sms);
      const reference = String(tx.reference_user ?? '').trim().toLowerCase();
      const usernameLower = String(customer.username).trim().toLowerCase();
      const linkedToOther = (reference && reference !== usernameLower && reference !== String(customer.id));
      if (kind === 'send_money' || linkedToOther) {
        throw walletError('TRX_NOT_ELIGIBLE', 'This looks like a Send Money payment. Use Send Money to top up with this TrxID.');
      }
      if (kind !== 'cash_in') {
        throw walletError('TRX_NOT_ELIGIBLE', 'This payment could not be confirmed as a Cash In payment. If this was a Send Money payment, use Send Money instead.');
      }
      // Amount must match the payment exactly.
      if (moneyCents(tx.amount) !== moneyCents(amount)) {
        throw walletError('TRX_AMOUNT_MISMATCH', 'Top-up amount does not match the payment amount.');
      }
      // Atomic claim on the raw-SMS row (same pattern as topupWithTrx).
      const claimed = await rawSms.claimSms(client.query, { id: tx.id, claimedBy: customer.username, claimFlow: 'wallet' });
      if (!claimed) {
        throw walletError('TRX_ALREADY_USED', 'This TrxID was already used.');
      }
      // Create the verified transactions row, then credit. Any failure
      // rolls the claim and the row back together.
      const verifiedTx = await rawSms.createVerifiedTransaction(client.query, {
        sms: tx, matchedUsername: customer.username, claimedBy: customer.username, claimFlow: 'wallet', serviceType: 'pppoe'
      });
      if (!verifiedTx) throw walletError('TRX_ALREADY_USED', 'This TrxID was already used.');
      await rawSms.linkSmsToTransaction(client.query, { id: tx.id, transactionId: verifiedTx.id });
      const credited = await postCredit(client, {
        customerId: customer.id,
        lockedBalanceCents: moneyCents(customer.wallet_balance),
        amountCentsValue: moneyCents(amount),
        type: 'topup',
        referenceTrxId: normalizedTrx,
        note: 'Wallet top-up via TrxID ' + normalizedTrx + ' (Cash In)',
        createdBy: createdBy || null,
        idempotencyKey: null
      });
      await client.query(
        "UPDATE transactions SET status='PAID', used=true, needs_reconciliation=false WHERE id=$1 AND status='processing'",
        [verifiedTx.id]
      );
      void require('./referralService').creditReferralBonusIfEligible({ referredCustomerId: customer.id, paymentAmount: Number(amount) }).catch(() => {});
      return { replayed: false, balanceAfter: credited.balanceAfter, ledgerId: credited.ledgerId, amount: Number(amount) };
    }
    // (e) No SMS log row yet: park it as a pending request for admin
    // approval. Never credit, never invent a transactions row.
    if (normalizedMethod !== 'bkash' && normalizedMethod !== 'nagad') {
      throw walletError('INVALID_METHOD', 'Choose bKash or Nagad for a Cash In top-up.');
    }
    const inserted = await client.query(
      'INSERT INTO wallet_topup_requests (customer_id, trx_id, amount, method, channel, otp_verified_at) ' +
      "VALUES ($1, $2, $3::numeric, $4, 'cash_in', NOW()) ON CONFLICT (trx_id) DO NOTHING RETURNING id",
      [customer.id, normalizedTrx, centsToDecimal(moneyCents(amount)), normalizedMethod]
    );
    if (inserted.rows && inserted.rows.length) {
      return { pending: true, requestId: inserted.rows[0].id, trxId: normalizedTrx, amount: Number(amount), method: normalizedMethod, channel: 'cash_in' };
    }
    const existing = await client.query(
      'SELECT id, customer_id, amount, method, status FROM wallet_topup_requests WHERE trx_id=$1 LIMIT 1',
      [normalizedTrx]
    );
    const row = existing.rows && existing.rows[0];
    if (!row || Number(row.customer_id) !== Number(customer.id) || String(row.status) !== 'pending') {
      throw walletError('TRX_ALREADY_USED', 'This TrxID is already linked to another top-up request.');
    }
    return { pending: true, requestId: row.id, trxId: normalizedTrx, amount: Number(row.amount), method: row.method, channel: 'cash_in' };
  });
}

// Approves a pending Cash In top-up request (admin). ONE transaction:
// lock the request row, then the customer row, replay-check the ledger,
// credit via postCredit, mark the request approved, and mark the TrxID
// used/PAID in transactions if it has since arrived — so it can never be
// claimed again. The audit log is written by the controller after commit.
async function approveTopupRequest({ customerId, requestId, adminId }) {
  const numericRequestId = Number(requestId);
  if (!Number.isFinite(numericRequestId) || numericRequestId <= 0) {
    throw walletError('TOPUP_REQUEST_NOT_FOUND', 'Top-up request was not found.');
  }
  return db.withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['wallet:topup-request:' + numericRequestId]);
    const requestResult = await client.query(
      'SELECT * FROM wallet_topup_requests WHERE id=$1 AND customer_id=$2 LIMIT 1 FOR UPDATE',
      [numericRequestId, customerId]
    );
    const request = requestResult.rows && requestResult.rows[0];
    if (!request) throw walletError('TOPUP_REQUEST_NOT_FOUND', 'Top-up request was not found.');
    if (String(request.status) !== 'pending') {
      throw walletError('TOPUP_REQUEST_NOT_PENDING', 'This top-up request has already been reviewed.');
    }
    const normalizedTrx = String(request.trx_id ?? '').trim().toUpperCase();
    const amount = Number(request.amount);
    validateTopupAmount(amount);
    // Replay check: already credited through any path means approve is an error.
    const replay = await client.query(
      'SELECT id, customer_id, amount, balance_after FROM customer_wallet_transactions WHERE reference_trx_id=$1 LIMIT 1',
      [normalizedTrx]
    );
    if (replay.rows && replay.rows.length) {
      throw walletError('TRX_ALREADY_USED', 'This TrxID was already credited to a wallet.');
    }
    const customerResult = await client.query(
      'SELECT id, username, phone, wallet_balance FROM customers WHERE id=$1 LIMIT 1 FOR UPDATE',
      [customerId]
    );
    const customer = customerResult.rows && customerResult.rows[0];
    if (!customer) throw walletError('WALLET_NOT_FOUND', 'Customer was not found.');
    const credited = await postCredit(client, {
      customerId: customer.id,
      lockedBalanceCents: moneyCents(customer.wallet_balance),
      amountCentsValue: moneyCents(amount),
      type: 'topup',
      referenceTrxId: normalizedTrx,
      note: 'Wallet top-up via TrxID ' + normalizedTrx + ' (approved pending Cash In request)',
      createdBy: adminId || null,
      idempotencyKey: 'topup-request-' + request.id
    });
    // If the TrxID has since arrived in the SMS logs, claim it now and
    // record the verified PAID row, so it can never be credited a second
    // time through any path. Best-effort: no SMS row means nothing to mark.
    const arrived = await client.query(
      'SELECT * FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))=$1 LIMIT 1 FOR UPDATE',
      [normalizedTrx]
    );
    const sms = arrived.rows && arrived.rows[0];
    if (sms && !sms.claimed_at) {
      const inserted = await client.query(
        "INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,used,claimed_at,claimed_by,claim_flow,service_type,reference_user) " +
        "VALUES($1,$2,$3,$4::numeric,'PAID',$5,true,NOW(),$5,'wallet','pppoe',$6) ON CONFLICT (trx_id) DO NOTHING RETURNING id",
        [sms.channel || null, normalizedTrx, sms.sender_phone || null, sms.amount, customer.username, sms.reference_user || null]
      );
      const txRow = (inserted.rows && inserted.rows[0]) ||
        (await client.query('SELECT id FROM transactions WHERE UPPER(TRIM(trx_id))=$1 LIMIT 1', [normalizedTrx])).rows?.[0] || null;
      await client.query(
        'UPDATE mfs_sms_inbox SET claimed_at=NOW(), claimed_by=$1, claim_flow=$2, transaction_id=$3 WHERE id=$4',
        [customer.username, 'wallet', txRow ? txRow.id : null, sms.id]
      );
    }
    // reviewed_by is BIGINT: the admin identity is a username string, so it
    // is stored only when it is numeric, otherwise NULL.
    const adminIdValue = String(adminId ?? '');
    const reviewedBy = /^\d+$/.test(adminIdValue) ? Number(adminIdValue) : null;
    const marked = await client.query(
      "UPDATE wallet_topup_requests SET status='approved', reviewed_by=$1, reviewed_at=NOW() WHERE id=$2 AND status='pending' RETURNING id",
      [reviewedBy, request.id]
    );
    if (marked.rowCount !== 1) {
      throw walletError('TOPUP_REQUEST_NOT_PENDING', 'This top-up request has already been reviewed.');
    }
    void require('./referralService').creditReferralBonusIfEligible({ referredCustomerId: customer.id, paymentAmount: Number(amount) }).catch(() => {});
    return { replayed: false, balanceAfter: credited.balanceAfter, ledgerId: credited.ledgerId, amount, trxId: normalizedTrx, method: request.method, channel: request.channel };
  });
}

async function renewWithWallet({ customerId, idempotencyKey, createdBy }) {
  const key = idempotencyKey ? validateIdempotencyKey(idempotencyKey) : crypto.randomUUID();
  // transactions.trx_id is VARCHAR(100); hash a long key so WALLET-<key> fits.
  const walletTrxId = key.length > 93 ? 'WALLET-' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 32) : 'WALLET-' + key;
  // Lazy requires: the payment controller pulls in the router stack; only the
  // renewal path needs it (top-up / balance / admin paths stay light).
  const paymentController = require('../controllers/paymentController');
  const headResult = await db.query(
    'SELECT id, username, phone FROM customers WHERE id=$1 LIMIT 1',
    [customerId]
  );
  const head = headResult.rows && headResult.rows[0];
  if (!head) throw walletError('WALLET_NOT_FOUND', 'Customer was not found.');
  // (a) Load customer + package (price, plan, duration) via the payment controller.
  const pkg = await paymentController.getCustomerPackage(head.username);
  if (!pkg) throw walletError('WALLET_NOT_FOUND', 'Customer was not found.');
  const price = Number(pkg.price || 0);
  if (!Number.isFinite(price) || price <= 0) {
    throw walletError('NO_PLAN_PRICE', 'This customer has no package price to renew.');
  }
  const planName = pkg.plan_name;
  const durationMonths = pkg.duration_months || 1;
  // (b) Same-date monthly expiry (shared renewalService via the controller).
  const expiry = await paymentController.renewalExpirationDate(durationMonths, pkg.expiration_date);
  const renewal = {
    expiration: expiry,
    profile: pkg.profile_name || pkg.profile,
    pool: pkg.pool_name,
    comment: 'EXP: ' + expiry
  };
  // (c) ONE transaction: replay check, then charge (ledger + balance +
  // persistCustomerRenewal + wallet transactions row). The router sync happens
  // AFTER commit (step e) — charge-first, unlike the webhook router-first order.
  const charged = await db.withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['wallet:renew:' + key]);
    const replay = await client.query(
      'SELECT id, amount, balance_after FROM customer_wallet_transactions WHERE customer_id=$1 AND idempotency_key=$2 LIMIT 1',
      [head.id, key]
    );
    if (replay.rows && replay.rows.length) {
      const existing = replay.rows[0];
      return {
        replayed: true,
        ledgerId: existing.id,
        balanceAfter: Number(existing.balance_after),
        price: Number(existing.amount)
      };
    }
    const locked = await client.query(
      'SELECT id, username, phone, wallet_balance FROM customers WHERE id=$1 LIMIT 1 FOR UPDATE',
      [head.id]
    );
    const customer = locked.rows && locked.rows[0];
    if (!customer) throw walletError('WALLET_NOT_FOUND', 'Customer was not found.');
    const debited = await postDebit(client, {
      customerId: customer.id,
      lockedBalanceCents: moneyCents(customer.wallet_balance),
      amountCentsValue: moneyCents(price),
      type: 'renewal_debit',
      referenceTrxId: null,
      note: 'Renew ' + planName + ' to ' + expiry,
      createdBy: createdBy || null,
      idempotencyKey: key
    });
    await paymentController.persistCustomerRenewal(client.query.bind(client), pkg, renewal);
    await client.query(
      "INSERT INTO transactions (channel, trx_id, sender_phone, amount, status, matched_username, used, service_type, sale_type, reference_user) " +
      "VALUES ('cash', $1, $2, $3::numeric, 'PAID', $4, TRUE, 'pppoe', 'manual', $4) ON CONFLICT (trx_id) DO NOTHING",
      [walletTrxId, customer.phone || null, centsToDecimal(moneyCents(price)), customer.username]
    );
    return { replayed: false, ledgerId: debited.ledgerId, balanceAfter: debited.balanceAfter, price };
  });
  // (d) Audit log AFTER commit (logAuditAction swallows its own errors).
  await logAuditAction({
    customerId: head.id,
    adminId: createdBy,
    action: 'RENEW',
    details: {
      message: 'Renewed ' + planName + ' with wallet ৳' + price + ' to ' + expiry,
      amount: price,
      method: 'wallet',
      trxId: walletTrxId,
      newExpiration: expiry
    },
    ipAddress: null
  });
  // (e) Router sync AFTER commit. updateSecret failing means the charge stands
  // but provisioning is pending (caller maps to 503; a retry with the same
  // idempotency key replays the charge and re-attempts the router). A kick
  // failure is logged and ignored — the renewal stands.
  const renewalService = require('../services/renewalService');
  const mikrotikService = require('../services/mikrotikService');
  let routerUpdated = false;
  try {
    await renewalService.applyRouterRenewal(mikrotikService, head.username, {
      password: pkg.password,
      profile: renewal.profile,
      comment: renewal.comment,
      disabled: false,
      onMutation: () => { routerUpdated = true; }
    });
  } catch (routerError) {
    if (routerUpdated) {
      console.error('[CustomerWallet] Router kick failed after wallet renewal for ' + head.username + ':', routerError.message);
    } else {
      const error = walletError('ROUTER_PROVISIONING_PENDING', 'Renewal was charged but router provisioning is pending. Retry with the same idempotency key.');
      error.charged = true;
      error.newExpiration = expiry;
      error.balanceAfter = charged.balanceAfter;
      throw error;
    }
  }
  return {
    replayed: charged.replayed,
    newExpiration: expiry,
    balanceAfter: charged.balanceAfter,
    ledgerId: charged.ledgerId,
    price: charged.price,
    planName,
    username: head.username,
    phone: head.phone || null
  };
}

async function adminAdjust({ customerId, amount, type, note, adminId, idempotencyKey }) {
  if (type !== 'admin_credit' && type !== 'admin_debit') {
    throw walletError('INVALID_TYPE', "Adjustment type must be 'admin_credit' or 'admin_debit'.");
  }
  const cleanNote = String(note ?? '').trim();
  if (!cleanNote) {
    throw walletError('NOTE_REQUIRED', 'A note is required for a manual wallet adjustment.');
  }
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0 || !hasAtMostTwoDecimals(n)) {
    throw walletError('INVALID_AMOUNT', 'Adjustment amount must be a positive value with at most two decimal places.');
  }
  // Every ledger row carries a key: the caller-supplied one, or a generated UUID.
  const key = idempotencyKey ? validateIdempotencyKey(idempotencyKey) : crypto.randomUUID();
  const result = await db.withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['wallet:admin:' + key]);
    const replay = await client.query(
      'SELECT id, amount, balance_after FROM customer_wallet_transactions WHERE customer_id=$1 AND idempotency_key=$2 LIMIT 1',
      [customerId, key]
    );
    if (replay.rows && replay.rows.length) {
      const existing = replay.rows[0];
      return { replayed: true, balanceAfter: Number(existing.balance_after), ledgerId: existing.id };
    }
    const locked = await client.query(
      'SELECT id, wallet_balance FROM customers WHERE id=$1 LIMIT 1 FOR UPDATE',
      [customerId]
    );
    const customer = locked.rows && locked.rows[0];
    if (!customer) throw walletError('WALLET_NOT_FOUND', 'Customer was not found.');
    const lockedBalanceCents = moneyCents(customer.wallet_balance);
    const amountCentsValue = moneyCents(amount);
    const posted = type === 'admin_credit'
      ? await postCredit(client, {
          customerId: customer.id,
          lockedBalanceCents,
          amountCentsValue,
          type,
          referenceTrxId: null,
          note: cleanNote,
          createdBy: adminId || null,
          idempotencyKey: key
        })
      : await postDebit(client, {
          customerId: customer.id,
          lockedBalanceCents,
          amountCentsValue,
          type,
          referenceTrxId: null,
          note: cleanNote,
          createdBy: adminId || null,
          idempotencyKey: key
        });
    return { replayed: false, balanceAfter: posted.balanceAfter, ledgerId: posted.ledgerId };
  });
  await logAuditAction({
    customerId,
    adminId,
    action: type === 'admin_credit' ? 'WALLET_CREDIT' : 'WALLET_DEBIT',
    details: {
      message: (type === 'admin_credit' ? 'Wallet credited ৳' : 'Wallet debited ৳') + n + (result.replayed ? ' (replay)' : ''),
      amount: n,
      note: cleanNote,
      balanceAfter: result.balanceAfter
    },
    ipAddress: null
  });
  return result;
}

// GL auto-post (PR2): wallet top-up = liability, wallet renewal = income.
// Fire-and-forget + idempotent on ledger id; never breaks wallet flow.
function glPostWallet(result, kind, amount) {
  if (!result || result.replayed || result.pending || !result.ledgerId) return;
  try {
    const gl = require('./glService');
    const tenantId = require('./tenantContext').getCurrentTenantId();
    const entry = kind === 'renewal'
      ? gl.walletRenewalEntry({ tenantId, sourceId: 'wallet-ledger:' + result.ledgerId, amount })
      : gl.walletTopupEntry({ tenantId, sourceId: 'wallet-ledger:' + result.ledgerId, amount });
    void gl.postSafely(entry);
  } catch (_) { /* GL optional */ }
}
function issueWalletRenewalInvoice(args, result) {
  if (!result || result.replayed || !result.ledgerId || !(Number(result.price) > 0)) return;
  try {
    const tenantId = require('./tenantContext').getCurrentTenantId();
    if (!Number.isSafeInteger(Number(tenantId)) || Number(tenantId) < 1) return;
    void require('./invoiceService').issueInvoiceSafe({
      tenantId,
      customer: {
        id: args.customerId,
        username: result.username || null,
        phone: result.phone || null,
        package_name: result.planName || null,
        expiration_date: result.newExpiration || null
      },
      amount: Number(result.price),
      paidAmount: Number(result.price),
      sourceType: 'wallet_renewal',
      sourceId: 'wallet-ledger:' + result.ledgerId
    });
  } catch (_) { /* Invoice optional */ }
}
async function topupWithTrxGl(args) { const r = await topupWithTrx(args); glPostWallet(r, 'topup', args.amount); return r; }
async function topupWithCashInGl(args) { const r = await topupWithCashIn(args); glPostWallet(r, 'topup', args.amount); return r; }
async function approveTopupRequestGl(args) { const r = await approveTopupRequest(args); glPostWallet(r, 'topup', r.amount); return r; }
async function renewWithWalletGl(args) { const r = await renewWithWallet(args); issueWalletRenewalInvoice(args, r); glPostWallet(r, 'renewal', r.price); return r; }

module.exports = {
  MIN_TOPUP,
  moneyCents,
  validateTopupAmount,
  getBalance,
  getHistory,
  getWallet,
  topupWithTrx: topupWithTrxGl,
  topupWithCashIn: topupWithCashInGl,
  approveTopupRequest: approveTopupRequestGl,
  renewWithWallet: renewWithWalletGl,
  adminAdjust
};

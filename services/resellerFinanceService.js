'use strict';

const db = require('../db');

function financeError(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code });
}
function positiveId(value, label) {
  const text = String(value ?? '').trim();
  if (!/^[1-9]\d{0,18}$/.test(text) || BigInt(text) > 9223372036854775807n) {
    throw financeError('A valid ' + label + ' is required.', 400, 'INVALID_' + label.toUpperCase());
  }
  return text;
}
function amountCents(value) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(0|[1-9]\d{0,11})(?:\.(\d{1,2}))?$/);
  if (!match) throw financeError('Amount must be a positive monetary value with at most two decimal places.', 400, 'INVALID_AMOUNT');
  const cents = BigInt(match[1]) * 100n + BigInt((match[2] || '').padEnd(2, '0') || '0');
  if (cents <= 0n) throw financeError('Amount must be greater than zero.', 400, 'INVALID_AMOUNT');
  return cents;
}
function nonNegativeCents(value, label) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(0|[1-9]\d{0,11})(?:\.(\d{1,2}))?$/);
  if (!match) throw financeError((label || 'Amount') + ' must be a non-negative monetary value.', 400, 'INVALID_AMOUNT');
  return BigInt(match[1]) * 100n + BigInt((match[2] || '').padEnd(2, '0') || '0');
}
function decimal(cents) {
  return (cents / 100n).toString() + '.' + (cents % 100n).toString().padStart(2, '0');
}
function idempotencyKey(value) {
  const key = String(value ?? '').trim();
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(key)) {
    throw financeError('A valid Idempotency-Key header (8–120 safe characters) is required.', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  return key;
}
function actorId(value, required = false) {
  if (value === null || value === undefined || String(value).trim() === '') {
    if (required) throw financeError('An authenticated admin actor is required to post a finance settlement.', 401, 'AUTHENTICATED_ACTOR_REQUIRED');
    return null;
  }
  return positiveId(value, 'authenticated admin actor');
}
function normalizeProvider(value) {
  const provider = String(value ?? 'manual').trim();
  if (!provider || provider.length > 60) throw financeError('Payment provider must be 1–60 characters.', 400, 'INVALID_PAYMENT_PROVIDER');
  return provider;
}
function normalizeOptional(value, label, max) {
  const text = String(value ?? '').trim();
  if (text.length > max) throw financeError(label + ' is too long.', 400, 'INVALID_' + label.toUpperCase().replace(/ /g, '_'));
  return text || null;
}
function assertReplay(existing, input) {
  const same = String(existing.account_id) === String(input.accountId) &&
    Number(existing.reseller_id) === Number(input.resellerId) &&
    String(existing.entry_type) === input.entryType &&
    String(existing.account_type) === input.accountType &&
    amountCents(existing.amount) === input.amountCents;
  if (!same) throw financeError('This global Idempotency-Key was already used for a different finance operation.', 409, 'IDEMPOTENCY_KEY_CONFLICT');
}
async function lockedAccount(client, resellerId) {
  const result = await client.query(
    'SELECT id,reseller_id,billing_mode,wallet_balance,receivable_balance,credit_limit,currency,account_status ' +
    'FROM public.reseller_billing_accounts WHERE reseller_id=$1 LIMIT 1 FOR UPDATE',
    [resellerId]
  );
  const account = result.rows?.[0];
  if (!account) throw financeError('Reseller billing account was not found.', 404, 'BILLING_ACCOUNT_NOT_FOUND');
  if (account.account_status !== 'active') throw financeError('Reseller billing account is not active.', 409, 'BILLING_ACCOUNT_INACTIVE');
  if (!['prepaid', 'postpaid'].includes(account.billing_mode)) throw financeError('Reseller billing mode is invalid.', 409, 'INVALID_BILLING_MODE');
  return account;
}
async function post(input, mode, transaction) {
  const resellerId = Number(positiveId(input.resellerId, 'reseller'));
  const actor = actorId(input.actorUserId, true);
  const amount = amountCents(input.amount);
  const key = idempotencyKey(input.idempotencyKey);
  const settlementType = mode === 'prepaid' ? 'wallet_topup' : 'receivable_payment';
  const accountType = mode === 'prepaid' ? 'wallet' : 'receivable';
  const provider = normalizeProvider(input.paymentProvider);
  const reference = normalizeOptional(input.externalReference, 'external reference', 120);
  const notes = normalizeOptional(input.notes, 'notes', 2000);
  const tenantId = require('./tenantContext').requireTenantId();
  const execute = async client => {
    // P2-25: namespace the lock by tenant. The replay lookup is ALS-scoped,
    // but the bare idempotency key would serialize a tenant-2 posting
    // against an unrelated tenant-1 posting with the same key.
    // Upgraded databases retain required settlement columns from v1. Fresh
    // v1.3 installs use posted/credit entries. Both contracts are append-only.
    const contract = await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1)), " +
      "EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.reseller_settlements'::regclass AND attname='settlement_type' AND NOT attisdropped) AS legacy, " +
      "EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.reseller_settlements'::regclass AND conname='reseller_settlements_status_check' AND pg_get_constraintdef(oid) LIKE '%posted%') AS posted, " +
      "EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.reseller_ledger_entries'::regclass AND conname='reseller_ledger_entries_entry_type_check' AND pg_get_constraintdef(oid) NOT LIKE '%wallet_topup%') AS credit_only",
      [tenantId + ':' + key]);
    const { legacy, posted, credit_only: creditOnly } = contract.rows[0] || {};
    const entryType = creditOnly ? (mode === 'prepaid' ? 'wallet_credit' : 'receivable_payment')
      : mode === 'prepaid' ? 'wallet_topup' : 'receivable_settlement';
    const prior = await client.query(
      'SELECT id,billing_account_id AS account_id,reseller_id,account_type,entry_type,amount,settlement_id,idempotency_key ' +
      'FROM public.reseller_ledger_entries WHERE idempotency_key=$1 LIMIT 1',
      [key]
    );
    if (prior.rows?.length) {
      const existing = prior.rows[0];
      const currentAccount = await client.query(
        'SELECT id,reseller_id,billing_mode,wallet_balance,receivable_balance,credit_limit,currency,account_status ' +
        'FROM public.reseller_billing_accounts WHERE reseller_id=$1 LIMIT 1',
        [resellerId]
      );
      if (!currentAccount.rows?.[0]) throw financeError('Reseller billing account was not found.', 404, 'BILLING_ACCOUNT_NOT_FOUND');
      assertReplay(existing, { accountId: currentAccount.rows[0].id, resellerId, entryType, accountType, amountCents: amount });
      const accountResult = currentAccount;
      return { replayed: true, ledgerEntryId: String(existing.id), settlementId: existing.settlement_id ? String(existing.settlement_id) : null, account: accountResult.rows?.[0] || null };
    }

    const account = await lockedAccount(client, resellerId);
    if (account.billing_mode !== mode) {
      throw financeError(mode === 'prepaid'
        ? 'Wallet top-up is available only for prepaid reseller accounts.'
        : 'Receivable settlement is available only for postpaid reseller accounts.',
      409, 'BILLING_MODE_OPERATION_MISMATCH');
    }
    const amountText = decimal(amount);
    if (mode === 'postpaid' && amount > nonNegativeCents(account.receivable_balance, 'Receivable balance')) {
      throw financeError('Settlement amount exceeds the outstanding receivable balance.', 409, 'SETTLEMENT_EXCEEDS_RECEIVABLE');
    }

    const columns = legacy ? ',account_id,settlement_type,payment_provider,received_by' : '';
    const values = legacy ? ',$1,$10,$11,$12' : '';
    const params = [account.id, resellerId, key, amountText, account.currency, provider, reference, actor, notes];
    if (legacy) params.push(settlementType,provider,actor);
    const settlementResult = await client.query(
      'INSERT INTO public.reseller_settlements ' +
      '(billing_account_id,reseller_id,idempotency_key,amount,currency,payment_method,external_reference,actor_user_id,status,received_at,notes' + columns + ') ' +
      "VALUES ($1,$2,$3,$4::numeric,$5,$6,$7,$8,'" + (posted ? 'posted' : 'completed') + "',NOW(),$9" + values + ") RETURNING id",
      params
    );
    const settlement = settlementResult.rows?.[0];
    if (!settlement) throw financeError('Finance settlement record was not persisted.', 503, 'SETTLEMENT_PERSIST_FAILED');

    const updateSql = mode === 'prepaid'
      ? 'UPDATE public.reseller_billing_accounts SET wallet_balance=wallet_balance+$1::numeric,updated_at=NOW() ' +
        "WHERE id=$2 AND reseller_id=$3 AND billing_mode='prepaid' AND account_status='active' " +
        'RETURNING id,reseller_id,billing_mode,wallet_balance,receivable_balance,credit_limit,currency,account_status'
      : 'UPDATE public.reseller_billing_accounts SET receivable_balance=receivable_balance-$1::numeric,updated_at=NOW() ' +
        "WHERE id=$2 AND reseller_id=$3 AND billing_mode='postpaid' AND account_status='active' " +
        'AND receivable_balance >= $1::numeric ' +
        'RETURNING id,reseller_id,billing_mode,wallet_balance,receivable_balance,credit_limit,currency,account_status';
    const updated = await client.query(updateSql, [amountText, account.id, resellerId]);
    if (updated.rowCount !== 1) {
      throw financeError(mode === 'prepaid' ? 'Wallet top-up could not be applied to the active prepaid account.' : 'Receivable settlement could not be applied to the outstanding postpaid balance.', 409, mode === 'prepaid' ? 'WALLET_TOPUP_REJECTED' : 'SETTLEMENT_EXCEEDS_RECEIVABLE');
    }

    const description = mode === 'prepaid'
      ? 'Admin wallet top-up' + (reference ? ' · ' + reference : '')
      : 'Admin receivable settlement' + (reference ? ' · ' + reference : '');
    const ledgerResult = await client.query(
      'INSERT INTO public.reseller_ledger_entries ' +
      '(billing_account_id,reseller_id,account_type,entry_type,amount,currency,batch_id,settlement_id,idempotency_key,description,actor_user_id) ' +
      'VALUES ($1,$2,$3,$4,$5::numeric,$6,NULL,$7,$8,$9,$10) RETURNING id',
      [account.id, resellerId, accountType, entryType, amountText, account.currency, settlement.id, key, description, actor]
    );
    if (ledgerResult.rowCount !== 1) throw financeError('Append-only finance ledger posting failed.', 503, 'LEDGER_POST_FAILED');
    return { replayed: false, ledgerEntryId: String(ledgerResult.rows[0].id), settlementId: String(settlement.id), account: updated.rows[0] };
  };
  return transaction ? execute(transaction) : db.withTransaction(execute);
}
function postFinanceGl(input, mode, result) {
  if (result.replayed) return;
  const gl = require('./glService');
  const entry = mode === 'prepaid' ? gl.resellerTopupEntry : gl.resellerReceivableSettlementEntry;
  void gl.postSafely(entry({
    tenantId: require('./tenantContext').requireTenantId(),
    sourceId: 'reseller-ledger:' + result.ledgerEntryId, amount: input.amount,
    channel: input.paymentProvider, postedBy: String(input.actorUserId || 'admin')
  }));
}
async function postStandalone(input, mode) {
  const result = await post(input, mode);
  postFinanceGl(input, mode, result);
  return result;
}
async function walletTopup(input) { return postStandalone(input, 'prepaid'); }
async function receivableSettlement(input) { return postStandalone(input, 'postpaid'); }
async function updateCreditLimit(input) {
  const resellerId = Number(positiveId(input.resellerId, 'reseller'));
  const actor = actorId(input.actorUserId);
  const limit = nonNegativeCents(input.creditLimit, 'Credit limit');
  return db.withTransaction(async client => {
    const account = await lockedAccount(client, resellerId);
    if (account.billing_mode !== 'postpaid') throw financeError('Credit limits apply only to postpaid reseller accounts.', 409, 'BILLING_MODE_OPERATION_MISMATCH');
    if (limit < nonNegativeCents(account.receivable_balance, 'Receivable balance')) {
      throw financeError('Credit limit cannot be reduced below the current outstanding receivable balance.', 409, 'CREDIT_LIMIT_BELOW_RECEIVABLE');
    }
    const result = await client.query(
      'UPDATE public.reseller_billing_accounts SET credit_limit=$1::numeric,updated_at=NOW() ' +
      "WHERE id=$2 AND reseller_id=$3 AND billing_mode='postpaid' AND receivable_balance <= $1::numeric " +
      'RETURNING id,reseller_id,billing_mode,wallet_balance,receivable_balance,credit_limit,currency,account_status',
      [decimal(limit), account.id, resellerId]
    );
    if (result.rowCount !== 1) throw financeError('Credit limit update failed its outstanding-receivable invariant.', 409, 'CREDIT_LIMIT_BELOW_RECEIVABLE');
    return { account: result.rows[0], updatedBy: actor };
  });
}
function customerChargeKey(value) {
  const key = String(value ?? '').trim();
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(key)) {
    throw financeError('A valid Idempotency-Key header (8–120 safe characters) is required.', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  return key;
}
async function prepareCustomerCharge(client, input) {
  const resellerId = Number(positiveId(input.resellerId, 'reseller'));
  const customerId = positiveId(input.customerId, 'customer');
  const amount = amountCents(input.amount);
  const key = customerChargeKey(input.idempotencyKey);
  const prior = await client.query(
    'SELECT id,billing_account_id,reseller_id,customer_id,account_type,entry_type,amount,description ' +
    'FROM public.reseller_ledger_entries WHERE reseller_id=$1 AND idempotency_key=$2 LIMIT 1',
    [resellerId, key]
  );
  if (prior.rows?.length) {
    const existing = prior.rows[0];
    const amountMatches = amountCents(existing.amount) === amount;
    const sameOperation = String(existing.customer_id) === customerId && amountMatches &&
      ['wallet_debit', 'receivable_charge'].includes(String(existing.entry_type));
    if (!sameOperation) throw financeError('This Idempotency-Key was already used for a different customer billing operation.', 409, 'IDEMPOTENCY_KEY_CONFLICT');
    return { replayed: true, existing, resellerId, customerId, amount, key };
  }

  const account = await lockedAccount(client, resellerId);
  if (amount <= 0n) throw financeError('The customer package must have a positive chargeable price.', 409, 'ZERO_PACKAGE_PRICE');
  if (account.billing_mode === 'prepaid') {
    if (amount > nonNegativeCents(account.wallet_balance, 'Wallet balance')) {
      throw financeError('Insufficient wallet balance for this customer package.', 400, 'INSUFFICIENT_WALLET_BALANCE');
    }
  } else if (nonNegativeCents(account.receivable_balance, 'Receivable balance') + amount > nonNegativeCents(account.credit_limit, 'Credit limit')) {
    throw financeError('This customer package exceeds your available postpaid credit limit.', 409, 'POSTPAID_CREDIT_LIMIT_EXCEEDED');
  }
  return { replayed: false, account, resellerId, customerId, amount, amountText: decimal(amount), key };
}
async function findCustomerCharge(client, resellerIdValue, customerIdValue, keyValue) {
  const resellerId = Number(positiveId(resellerIdValue, 'reseller'));
  const customerId = positiveId(customerIdValue, 'customer');
  const key = customerChargeKey(keyValue);
  const prior = await client.query(
    'SELECT id,billing_account_id,reseller_id,customer_id,account_type,entry_type,amount,description ' +
    'FROM public.reseller_ledger_entries WHERE reseller_id=$1 AND idempotency_key=$2 LIMIT 1',
    [resellerId, key]
  );
  if (!prior.rows?.length) return null;
  const existing = prior.rows[0];
  if (String(existing.customer_id) !== customerId || !['wallet_debit', 'receivable_charge'].includes(String(existing.entry_type))) {
    throw financeError('This Idempotency-Key was already used for a different customer billing operation.', 409, 'IDEMPOTENCY_KEY_CONFLICT');
  }
  return { replayed: true, existing, resellerId, customerId, key };
}
async function postCustomerCharge(client, input, prepared) {
  const charge = prepared || await prepareCustomerCharge(client, input);
  if (charge.replayed) return { replayed: true, ledgerEntryId: String(charge.existing.id), description: charge.existing.description || null };
  const { account, resellerId, customerId, amountText, key } = charge;
  const amountValue = decimal(charge.amount);
  const prepaid = account.billing_mode === 'prepaid';
  const update = await client.query(
    prepaid
      ? `UPDATE public.reseller_billing_accounts
         SET wallet_balance=wallet_balance-$1::numeric,updated_at=NOW()
         WHERE id=$2 AND reseller_id=$3 AND account_status='active'
           AND billing_mode='prepaid' AND wallet_balance >= $1::numeric
         RETURNING id,wallet_balance,receivable_balance,credit_limit,currency`
      : `UPDATE public.reseller_billing_accounts
         SET receivable_balance=receivable_balance+$1::numeric,updated_at=NOW()
         WHERE id=$2 AND reseller_id=$3 AND account_status='active'
           AND billing_mode='postpaid' AND receivable_balance+$1::numeric <= credit_limit
         RETURNING id,wallet_balance,receivable_balance,credit_limit,currency`,
    [amountText, account.id, resellerId]
  );
  if (update.rowCount !== 1) {
    throw financeError(prepaid ? 'Insufficient wallet balance for this customer package.' : 'This customer package exceeds your available postpaid credit limit.', prepaid ? 400 : 409, prepaid ? 'INSUFFICIENT_WALLET_BALANCE' : 'POSTPAID_CREDIT_LIMIT_EXCEEDED');
  }
  const entryType = prepaid ? 'wallet_debit' : 'receivable_charge';
  const accountType = prepaid ? 'wallet' : 'receivable';
  const description = String(input.description || 'Customer package charge').slice(0, 500);
  const actor = String(input.actorUserId ?? resellerId).trim();
  const ledger = await client.query(
    `INSERT INTO public.reseller_ledger_entries
       (billing_account_id,reseller_id,account_type,entry_type,amount,currency,
        customer_id,batch_id,settlement_id,idempotency_key,description,actor_user_id)
     VALUES ($1,$2,$3,$4,$5::numeric,$6,$7,NULL,NULL,$8,$9,$10)
     RETURNING id`,
    [account.id, resellerId, accountType, entryType, amountValue, account.currency, customerId, key, description, actor]
  );
  if (ledger.rowCount !== 1) throw financeError('The reseller customer charge could not be recorded in the ledger.', 503, 'LEDGER_POST_FAILED');
  return {
    replayed: false,
    ledgerEntryId: String(ledger.rows[0].id),
    description,
    billingMode: account.billing_mode,
    account: update.rows[0]
  };
}
async function chargeCustomer(client, input) {
  const prepared = await prepareCustomerCharge(client, input);
  return postCustomerCharge(client, input, prepared);
}
async function inspect(resellerIdValue) {
  const resellerId = Number(positiveId(resellerIdValue, 'reseller'));
  const accountResult = await db.query(
    'SELECT id,reseller_id,billing_mode,wallet_balance,receivable_balance,credit_limit,currency,account_status,created_at,updated_at ' +
    'FROM public.reseller_billing_accounts WHERE reseller_id=$1 LIMIT 1',
    [resellerId]
  );
  const account = accountResult.rows?.[0];
  if (!account) return null;
  const [ledger, settlements] = await Promise.all([
    db.query(
      'SELECT id,billing_account_id,account_type,entry_type,amount,currency,customer_id,batch_id,settlement_id,idempotency_key,description,actor_user_id,created_at ' +
      'FROM public.reseller_ledger_entries WHERE billing_account_id=$1 ORDER BY id DESC LIMIT 100',
      [account.id]
    ),
    db.query(
      'SELECT s.id,s.billing_account_id,s.idempotency_key,s.amount,a.currency,' +
      's.payment_method,s.external_reference,NULL::varchar AS settlement_type,s.status,' +
      's.actor_user_id,s.received_at,s.notes ' +
      'FROM public.reseller_settlements s ' +
      'INNER JOIN public.reseller_billing_accounts a ON a.id=s.billing_account_id AND a.reseller_id=s.reseller_id ' +
      'WHERE s.billing_account_id=$1 ORDER BY s.id DESC LIMIT 100',
      [account.id]
    )
  ]);
  return { account, ledgerEntries: ledger.rows || [], settlements: settlements.rows || [] };
}
async function updateBillingMode(input) {
  const resellerId = Number(positiveId(input.resellerId, 'reseller'));
  const actor = actorId(input.actorUserId);
  const billingMode = String(input.billingMode ?? input.billing_mode ?? '').trim().toLowerCase();
  if (!['prepaid', 'postpaid'].includes(billingMode)) {
    throw financeError('Billing mode must be prepaid or postpaid.', 400, 'INVALID_BILLING_MODE');
  }
  const hasCreditLimit = input.creditLimit !== undefined && input.creditLimit !== null && String(input.creditLimit).trim() !== '';
  const limitCents = hasCreditLimit ? nonNegativeCents(input.creditLimit, 'Credit limit') : null;

  return db.withTransaction(async client => {
    const account = await lockedAccount(client, resellerId);
    const currentReceivable = nonNegativeCents(account.receivable_balance, 'Receivable balance');
    if (billingMode === 'prepaid' && currentReceivable > 0n) {
      throw financeError('Settle the outstanding postpaid receivable balance before switching to prepaid mode.', 409, 'OUTSTANDING_RECEIVABLE_EXISTS');
    }
    const nextCreditLimit = billingMode === 'postpaid'
      ? (limitCents !== null ? decimal(limitCents) : String(account.credit_limit || '0.00'))
      : '0.00';
    if (billingMode === 'postpaid' && limitCents !== null && limitCents < currentReceivable) {
      throw financeError('Credit limit cannot be lower than the current receivable balance.', 409, 'CREDIT_LIMIT_BELOW_RECEIVABLE');
    }
    const result = await client.query(
      `UPDATE public.reseller_billing_accounts
       SET billing_mode=$1, credit_limit=$2::numeric, updated_at=NOW()
       WHERE id=$3 AND reseller_id=$4
       RETURNING id, reseller_id, billing_mode, wallet_balance, receivable_balance, credit_limit, currency, account_status`,
      [billingMode, nextCreditLimit, account.id, resellerId]
    );
    return { account: result.rows[0], updatedBy: actor };
  });
}

async function listTopupRequests({ tenantId, resellerId = null, status = null } = {}) {
  const tid = Number(tenantId);
  if (!Number.isSafeInteger(tid) || tid < 1) throw financeError('Valid tenant context is required.', 400, 'TENANT_CONTEXT_REQUIRED');
  const params = [tid];
  const where = ['tr.tenant_id=$1'];
  if (resellerId != null) {
    params.push(Number(positiveId(resellerId, 'reseller')));
    where.push('tr.reseller_id=$' + params.length);
  }
  if (status && ['pending', 'approved', 'rejected'].includes(String(status).toLowerCase())) {
    params.push(String(status).toLowerCase());
    where.push('tr.status=$' + params.length);
  }
  const result = await db.query(
    `SELECT tr.id, tr.tenant_id, tr.reseller_id, tr.request_type, tr.amount, tr.payment_method,
            tr.reference_code, tr.notes, tr.status, tr.admin_note, tr.reviewed_by, tr.reviewed_at,
            tr.ledger_entry_id, tr.created_at, tr.updated_at,
            r.name AS reseller_name, r.email AS reseller_email, r.phone AS reseller_phone
     FROM public.reseller_topup_requests tr
     LEFT JOIN public.resellers r ON r.id=tr.reseller_id
     WHERE ${where.join(' AND ')}
     ORDER BY CASE WHEN tr.status='pending' THEN 0 ELSE 1 END, tr.created_at DESC, tr.id DESC
     LIMIT 200`,
    params
  );
  return result.rows || [];
}

async function createTopupRequest({ tenantId, resellerId, amount, paymentMethod, referenceCode, notes, requestType }) {
  const tid = Number(tenantId);
  if (!Number.isSafeInteger(tid) || tid < 1) throw financeError('Valid tenant context is required.', 400, 'TENANT_CONTEXT_REQUIRED');
  const rid = Number(positiveId(resellerId, 'reseller'));
  const cents = amountCents(amount);
  const method = normalizeProvider(paymentMethod);
  const ref = normalizeOptional(referenceCode, 'reference code', 120);
  const cleanNotes = normalizeOptional(notes, 'notes', 1000);

  const accRes = await db.query(
    'SELECT billing_mode, account_status FROM public.reseller_billing_accounts WHERE reseller_id=$1 LIMIT 1',
    [rid]
  );
  const account = accRes.rows?.[0];
  if (!account || account.account_status !== 'active') {
    throw financeError('Your reseller billing account is not active.', 409, 'BILLING_ACCOUNT_INACTIVE');
  }
  const normalizedType = requestType && ['wallet_topup', 'receivable_settlement'].includes(String(requestType))
    ? String(requestType)
    : (account.billing_mode === 'postpaid' ? 'receivable_settlement' : 'wallet_topup');

  const inserted = await db.query(
    `INSERT INTO public.reseller_topup_requests
       (tenant_id, reseller_id, request_type, amount, payment_method, reference_code, notes, status)
     VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, 'pending')
     RETURNING id, tenant_id, reseller_id, request_type, amount, payment_method, reference_code, notes, status, created_at`,
    [tid, rid, normalizedType, decimal(cents), method, ref, cleanNotes]
  );
  return inserted.rows[0];
}

async function approveTopupRequest({ tenantId, requestId, adminNote = null, actorUserId, actorLabel = 'admin' }) {
  const tid = Number(tenantId);
  if (!Number.isSafeInteger(tid) || tid < 1) throw financeError('Valid tenant context is required.', 400, 'TENANT_CONTEXT_REQUIRED');
  const reqId = Number(positiveId(requestId, 'top-up request'));
  const actor = actorId(actorUserId, true);

  if (tid !== require('./tenantContext').requireTenantId()) throw financeError('Invalid tenant.', 403, 'INVALID_TENANT_ID');
  const outcome = await db.withTransaction(async client => {
    const found = await client.query(
      'SELECT id, reseller_id, request_type, amount, payment_method, reference_code, notes, status FROM public.reseller_topup_requests WHERE id=$1 AND tenant_id=$2 LIMIT 1 FOR UPDATE',
      [reqId, tid]
    );
    const request = found.rows?.[0];
    if (!request) throw financeError('Top-up request not found.', 404, 'TOPUP_REQUEST_NOT_FOUND');
    if (request.status !== 'pending') throw financeError('This top-up request has already been ' + request.status + '.', 409, 'TOPUP_REQUEST_ALREADY_PROCESSED');

    const postInput = {
      resellerId: request.reseller_id,
      amount: String(request.amount),
      paymentProvider: request.payment_method,
      externalReference: request.reference_code,
      notes: adminNote ? String(adminNote).slice(0, 500) : (request.notes || ('Approved top-up request #' + request.id)),
      actorUserId: actor,
      idempotencyKey: 'topup-req:' + String(request.id)
    };
    const mode = request.request_type === 'receivable_settlement' ? 'postpaid' : 'prepaid';
    const financeOutcome = await post(postInput, mode, client);
    const updated = await client.query(
      `UPDATE public.reseller_topup_requests
       SET status='approved', admin_note=$1, reviewed_by=$2, reviewed_at=NOW(), ledger_entry_id=$3, updated_at=NOW()
       WHERE id=$4 AND tenant_id=$5 AND status='pending'
       RETURNING *`,
      [normalizeOptional(adminNote, 'admin note', 500), String(actorLabel || actor).slice(0, 100), Number(financeOutcome.ledgerEntryId) || null, reqId, tid]
    );
    if (!updated.rows[0]) throw financeError('Request changed during approval.', 409, 'TOPUP_REQUEST_NOT_PENDING');
    return { request: updated.rows[0], finance: financeOutcome, postInput, mode };
  });
  postFinanceGl(outcome.postInput, outcome.mode, outcome.finance);
  return { request: outcome.request, finance: outcome.finance };
}

async function rejectTopupRequest({ tenantId, requestId, adminNote = null, actorLabel = 'admin' }) {
  const tid = Number(tenantId);
  if (!Number.isSafeInteger(tid) || tid < 1) throw financeError('Valid tenant context is required.', 400, 'TENANT_CONTEXT_REQUIRED');
  const reqId = Number(positiveId(requestId, 'top-up request'));
  const updated = await db.query(
    `UPDATE public.reseller_topup_requests
     SET status='rejected', admin_note=$1, reviewed_by=$2, reviewed_at=NOW(), updated_at=NOW()
     WHERE id=$3 AND tenant_id=$4 AND status='pending'
     RETURNING *`,
    [normalizeOptional(adminNote, 'admin note', 500), String(actorLabel || 'admin').slice(0, 100), reqId, tid]
  );
  if (!updated.rows?.length) {
    const check = await db.query('SELECT status FROM public.reseller_topup_requests WHERE id=$1 AND tenant_id=$2 LIMIT 1', [reqId, tid]);
    if (!check.rows?.length) throw financeError('Top-up request not found.', 404, 'TOPUP_REQUEST_NOT_FOUND');
    throw financeError('This top-up request has already been ' + check.rows[0].status + '.', 409, 'TOPUP_REQUEST_ALREADY_PROCESSED');
  }
  return { request: updated.rows[0] };
}

module.exports = { walletTopup, receivableSettlement, updateCreditLimit, updateBillingMode, listTopupRequests, createTopupRequest, approveTopupRequest, rejectTopupRequest, inspect, amountCents, idempotencyKey, prepareCustomerCharge, postCustomerCharge, chargeCustomer, findCustomerCharge };

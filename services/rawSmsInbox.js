'use strict';
// Internal raw-SMS inbox (mfs_sms_inbox).
//
// Every incoming MFS SMS lands here first — it is the ONLY place an
// unverified payment lives. A `transactions` row is created ONLY when a
// payment is claimed and verified (Hotspot -> 'processed', PPPoE/wallet ->
// 'PAID', via the 'processing' intermediate while provisioning runs), so
// the payment ledger, Customer 360, dashboards and revenue totals can
// never show an unverified payment again.
//
// The table is internal: no UI lists it, no revenue reads it, no customer
// payment history reads it. Claim paths look a payment up here by TrxID
// (or by phone + channel + exact amount within 30 minutes for the Hotspot
// / public phone fallback) and atomically mark it claimed; a failed claim
// releases the row instead of leaving a half-created payment behind.
//
// Claiming is atomic: UPDATE ... WHERE claimed_at IS NULL RETURNING id.
// Two concurrent claims for the same TrxID cannot both succeed — the
// loser gets zero rows and a 409.
//
// Retention: unclaimed rows older than 60 days, and claimed rows older
// than 60 days that are linked to a verified transactions row, are pruned
// by jobs/rawSmsInboxCleanup.js (boot + daily). Claimed-but-unlinked rows
// are never pruned: they are the crash window where a claim happened but
// the verified row was not linked yet.
const TABLE = 'mfs_sms_inbox';

function normalizeTrxId(value) {
  return String(value ?? '').trim().toUpperCase();
}

const SMS_COLUMNS = 'id,trx_id,channel,sender_phone,amount,reference_user,service_type,raw_sms,received_at,claimed_at,claimed_by,claim_flow,transaction_id';

// Records an incoming SMS, or returns the existing row when this TrxID was
// already recorded (MacroDroid retries must never double-record).
async function recordRawSms(query, { channel, trxId, senderPhone, amount, referenceUser, serviceType, rawSms }) {
  const trx = normalizeTrxId(trxId);
  const inserted = await query(
    'INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms) ' +
    'VALUES($1,$2,$3,$4::numeric,$5,$6,$7) ON CONFLICT (trx_id) DO NOTHING RETURNING ' + SMS_COLUMNS,
    [channel || null, trx, senderPhone || null, amount, referenceUser || null, serviceType || null, rawSms || null]
  );
  if (inserted.rows && inserted.rows.length) return { row: inserted.rows[0], created: true };
  const existing = await query(
    'SELECT ' + SMS_COLUMNS + ' FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))=$1 LIMIT 1',
    [trx]
  );
  return { row: (existing.rows && existing.rows[0]) || null, created: false };
}

async function findByTrxId(query, trxId) {
  const result = await query(
    'SELECT ' + SMS_COLUMNS + ' FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))=$1 LIMIT 1',
    [normalizeTrxId(trxId)]
  );
  return (result.rows && result.rows[0]) || null;
}

async function findByTrxIdForUpdate(query, trxId) {
  const result = await query(
    'SELECT ' + SMS_COLUMNS + ' FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))=$1 LIMIT 1 FOR UPDATE',
    [normalizeTrxId(trxId)]
  );
  return (result.rows && result.rows[0]) || null;
}

// Phone fallback: the sender phone + provider + exact amount within the
// last 30 minutes. Returns up to 2 rows so the caller can reject an
// ambiguous match (0 -> not found, >1 -> ambiguous, exactly 1 -> claim).
async function findByPhone(query, { channel, phone, amount }) {
  const result = await query(
    'SELECT ' + SMS_COLUMNS + ' FROM mfs_sms_inbox ' +
    "WHERE channel=$1 AND REGEXP_REPLACE(COALESCE(sender_phone,''),'[^0-9]','','g') IN ($2,'880'||SUBSTRING($2 FROM 2)) " +
    'AND ROUND(amount::numeric,2)=ROUND($3::numeric,2) AND claimed_at IS NULL ' +
    "AND received_at >= NOW()-INTERVAL '30 minutes' ORDER BY received_at DESC LIMIT 2",
    [String(channel || '').toLowerCase(), String(phone || ''), amount]
  );
  return result.rows || [];
}

// Atomic claim. Returns the claimed row, or null when another request
// already claimed this SMS.
async function claimSms(query, { id, claimedBy, claimFlow }) {
  const result = await query(
    'UPDATE mfs_sms_inbox SET claimed_at=NOW(), claimed_by=$1, claim_flow=$2 WHERE id=$3 AND claimed_at IS NULL RETURNING ' + SMS_COLUMNS,
    [String(claimedBy || ''), String(claimFlow || ''), id]
  );
  return (result.rows && result.rows[0]) || null;
}

// Releases a claim after a failed provision (pre-router failure only).
// The SMS becomes claimable again and no transactions row may reference it.
async function releaseSms(query, id) {
  const result = await query(
    'UPDATE mfs_sms_inbox SET claimed_at=NULL, claimed_by=NULL, claim_flow=NULL, transaction_id=NULL WHERE id=$1 AND claimed_at IS NOT NULL RETURNING id',
    [id]
  );
  return (result.rows && result.rows[0]) || null;
}

async function linkSmsToTransaction(query, { id, transactionId }) {
  const result = await query(
    'UPDATE mfs_sms_inbox SET transaction_id=$1 WHERE id=$2 RETURNING id',
    [transactionId, id]
  );
  return (result.rows && result.rows[0]) || null;
}

// Creates the intermediate verified transactions row for a claimed SMS.
// Status is 'processing' while provisioning runs; the caller finalises it
// to 'processed' (Hotspot) or 'PAID' (PPPoE/wallet) or deletes it on a
// pre-router failure. Never creates a row for an unclaimed SMS.
async function createVerifiedTransaction(query, { sms, matchedUsername, claimedBy, claimFlow, serviceType, saleType }) {
  const result = await query(
    'INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,claimed_at,claimed_by,claim_flow,service_type,reference_user,sale_type) ' +
    "VALUES($1,$2,$3,$4::numeric,'processing',$5,$6,true,NOW(),$7,$8,$9,$10,$11) RETURNING id",
    [
      sms.channel || null,
      normalizeTrxId(sms.trx_id),
      sms.sender_phone || null,
      sms.amount,
      matchedUsername || null,
      sms.raw_sms || null,
      String(claimedBy || ''),
      String(claimFlow || ''),
      serviceType || sms.service_type || null,
      sms.reference_user || null,
      saleType || null
    ]
  );
  return (result.rows && result.rows[0]) || null;
}

async function finalizeTransaction(query, { id, status, matchedUsername }) {
  const result = await query(
    "UPDATE transactions SET status=$1,used=true,matched_username=$2,needs_reconciliation=false WHERE id=$3 AND status='processing' AND used=true RETURNING id",
    [status, matchedUsername || null, id]
  );
  return (result.rows && result.rows[0]) || null;
}

// Deletes an intermediate 'processing' row after a pre-router failure.
// The guard (id + status='processing') means a finalised or reconciled
// row can never be removed by this call.
async function deleteIntermediateTransaction(query, id) {
  const result = await query(
    "DELETE FROM transactions WHERE id=$1 AND status='processing' RETURNING id",
    [id]
  );
  return (result.rows && result.rows[0]) || null;
}

module.exports = {
  TABLE,
  normalizeTrxId,
  recordRawSms,
  findByTrxId,
  findByTrxIdForUpdate,
  findByPhone,
  claimSms,
  releaseSms,
  linkSmsToTransaction,
  createVerifiedTransaction,
  finalizeTransaction,
  deleteIntermediateTransaction
};

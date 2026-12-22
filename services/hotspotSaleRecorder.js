"use strict";

// Idempotent Hotspot voucher sale recording.
//
// A voucher sale is ONE transactions row (status 'PAID') + ONE
// hotspot_voucher_payments row, linked from hotspot_vouchers.transaction_id.
// That pair is what Voucher Sales History (voucherSales) and
// All Payments -> Hotspot read, so recording it exactly once — and only
// when money actually changed hands — keeps both views consistent without
// double-counting:
//
//  - price <= 0 or explicitly free/complimentary: no sale row;
//  - voucher already linked to a prior payment (MFS/PGW/reseller/admin):
//    no second sale row;
//  - deterministic trx_id (ADM-MANUAL-<voucherId> / SCRATCH-<voucherId>)
//    with ON CONFLICT DO NOTHING: retries never duplicate the sale.
//
// tenant_id is written explicitly from the active tenant context; the
// tenant SQL rewriter leaves an explicit tenant_id column untouched.

const tenantContext = require("./tenantContext");

const SALE_TYPES = new Set(["manual", "scratch_card"]);

function saleTrxId(saleType, voucherId) {
  return (saleType === "manual" ? "ADM-MANUAL-" : "SCRATCH-") + voucherId;
}

/**
 * Record a voucher sale through `query` (db.query or a transaction
 * client's query, bound). Returns { recorded, reason, transactionId, trxId }.
 * Never throws for the gated cases; DB errors propagate to the caller.
 */
async function recordHotspotVoucherSale(query, {
  voucherId,
  price,
  phone = "",
  profile = "",
  saleType,
  matchedUsername = "",
  rawSms = "",
  claimedBy = "",
  complimentary = false,
  channel,
  tenantId
} = {}) {
  const id = Number(voucherId);
  const amount = Number(price || 0);
  if (!Number.isSafeInteger(id) || id < 1) return { recorded: false, reason: "invalid_voucher" };
  if (!SALE_TYPES.has(saleType)) return { recorded: false, reason: "invalid_sale_type" };
  if (complimentary || !Number.isFinite(amount) || amount <= 0) {
    return { recorded: false, reason: "free" };
  }
  const tid = Number(tenantId) >= 1 ? Number(tenantId) : tenantContext.requireTenantId();
  const trxId = saleTrxId(saleType, id);

  // All callers supply a transaction-bound query. Serialize competing claims
  // before checking either payment link.
  const locked = await query("SELECT id FROM hotspot_vouchers WHERE id=$1 AND tenant_id=$2 FOR UPDATE", [id,tid]);
  if (!locked.rows.length) throw new Error("Voucher unavailable for sale.");

  // Already paid for (MFS/PGW/reseller/admin/manual/scratch): the existing
  // ledger row is the sale; recording another would double-count.
  const existing = await query(
    "SELECT hp.transaction_id FROM hotspot_voucher_payments hp WHERE hp.voucher_id=$1::bigint AND hp.tenant_id=$2 " +
    "UNION ALL SELECT v.transaction_id FROM hotspot_vouchers v WHERE v.id=$1::bigint AND v.tenant_id=$2 AND v.transaction_id IS NOT NULL LIMIT 1",
    [id,tid]
  );
  if (existing.rows?.length) {
    return { recorded: false, reason: "already_recorded", transactionId: existing.rows[0].transaction_id, trxId };
  }

  const normalizedChannel = String(channel || "cash").trim().toLowerCase() || "cash";
  const inserted = await query(
    "INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,claim_flow,sale_type,claimed_at,claimed_by,tenant_id) " +
    "VALUES($9::text,$1::text,NULLIF($2::text,''),$3::numeric,'PAID',$4::text,$5::text,TRUE,'manual_hotspot',$6::text,NOW(),$7::text,$8::integer) " +
    "ON CONFLICT (trx_id) DO NOTHING RETURNING id,trx_id",
    [trxId, phone || "", amount, matchedUsername || "", rawSms || "", saleType, claimedBy || (saleType + ":" + id), tid, normalizedChannel]
  );
  let transactionId = inserted.rows?.[0]?.id || null;
  if (!transactionId) {
    // Recover a legacy partial write only when its financial identity matches.
    const prior = await query(
      "SELECT id FROM transactions WHERE trx_id=$1 AND tenant_id=$2 AND amount=$3 AND channel=$4 AND LOWER(status) IN ('paid','processed') FOR UPDATE",
      [trxId,tid,amount,normalizedChannel]
    );
    transactionId = prior.rows[0]?.id;
    if (!transactionId) throw new Error("Conflicting Hotspot transaction.");
  }
  const link = await query(
    "INSERT INTO hotspot_voucher_payments(transaction_id,voucher_id,phone,amount,profile,sale_type,tenant_id) " +
    "VALUES($1::bigint,$2::bigint,COALESCE(NULLIF($3::text,''),'Unlinked'),$4::numeric,$5::text,$6::text,$7::integer) RETURNING transaction_id",
    [transactionId, id, phone || "", amount, profile || "", saleType, tid]
  );
  const voucher = await query(
    "UPDATE hotspot_vouchers SET transaction_id=$1::bigint,updated_at=NOW() WHERE id=$2::bigint AND tenant_id=$3 AND transaction_id IS NULL RETURNING id",
    [transactionId,id,tid]
  );
  if (!link.rows.length || !voucher.rows.length) throw new Error("Incomplete voucher payment link.");
  const gl = require("./glService");
  const journal = await gl.postEntry(query, gl.paymentEntry({
    tenantId:tid, sourceId:"trx:"+trxId, amount, channel:normalizedChannel, hotspot:true
  }));
  if (!journal.entryId) throw new Error("Hotspot journal missing.");
  const glPosted = true;
  return { recorded: true, reason: "recorded", transactionId, trxId, glPosted };
}

module.exports = { recordHotspotVoucherSale, saleTrxId };

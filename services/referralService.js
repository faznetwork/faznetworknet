"use strict";

const crypto = require("node:crypto");
const db = require("../db");
const appSettings = require("./appSettings");

const MIN_REFERRAL_BONUS = 200;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function normalizeReferralCode(raw) {
  const cleaned = String(raw ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return cleaned.length >= 4 && cleaned.length <= 24 ? cleaned : null;
}

function generateCandidateCode(prefix = "FAZ") {
  const bytes = crypto.randomBytes(6);
  let body = "";
  for (let i = 0; i < 6; i++) {
    body += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return prefix + body;
}

function resolveBonusAmount(settings = {}) {
  const parsed = Number(settings.referral_bonus_amount ?? MIN_REFERRAL_BONUS);
  if (!Number.isFinite(parsed) || parsed < MIN_REFERRAL_BONUS) return MIN_REFERRAL_BONUS;
  return Number(parsed.toFixed(2));
}

async function ensureCustomerReferralCode(customerId, { query = db.query.bind(db) } = {}) {
  const id = Number(customerId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const existing = await query("SELECT referral_code FROM customers WHERE id=$1 LIMIT 1", [id]);
  if (!existing.rows?.length) return null;
  if (existing.rows[0].referral_code) return String(existing.rows[0].referral_code).trim().toUpperCase();

  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = generateCandidateCode("FAZ");
    try {
      const upd = await query(
        "UPDATE customers SET referral_code=$2 WHERE id=$1 AND referral_code IS NULL RETURNING referral_code",
        [id, candidate]
      );
      if (upd.rows?.[0]?.referral_code) return upd.rows[0].referral_code;
      const reread = await query("SELECT referral_code FROM customers WHERE id=$1 LIMIT 1", [id]);
      if (reread.rows?.[0]?.referral_code) return reread.rows[0].referral_code;
    } catch (err) {
      if (err?.code === "23505") continue;
      throw err;
    }
  }
  throw new Error("Could not generate a unique referral code.");
}

async function attachReferralOnCustomerCreate({ referredCustomerId, referralCode, query = db.query.bind(db), settings = null } = {}) {
  const code = normalizeReferralCode(referralCode);
  const referredId = Number(referredCustomerId);
  if (!code || !Number.isSafeInteger(referredId) || referredId < 1) {
    return { attached: false, reason: "no_code" };
  }

  const refRes = await query("SELECT id, referral_code FROM customers WHERE UPPER(referral_code)=$1 LIMIT 1", [code]);
  const referrer = refRes.rows?.[0];
  if (!referrer) return { attached: false, reason: "code_not_found" };
  if (Number(referrer.id) === referredId) {
    return { attached: false, reason: "self_referral_blocked" };
  }

  const cfg = settings || await appSettings.getAllSettings().catch(() => ({}));
  const bonusAmount = resolveBonusAmount(cfg);

  await query("UPDATE customers SET referred_by_customer_id=$2 WHERE id=$1 AND referred_by_customer_id IS NULL", [referredId, referrer.id]);
  const ins = await query(
    `INSERT INTO customer_referrals (referrer_customer_id, referred_customer_id, referral_code, bonus_amount, status, created_at)
     VALUES ($1, $2, $3, $4, 'pending', NOW())
     ON CONFLICT (referred_customer_id) DO NOTHING
     RETURNING *`,
    [referrer.id, referredId, code, bonusAmount]
  );
  return {
    attached: Boolean(ins.rows?.length),
    referrerId: Number(referrer.id),
    referral: ins.rows?.[0] || null
  };
}

async function notifyReferrerCredited({ phone, referrerName, bonusAmount, balanceAfter }, deps = {}) {
  const cleanPhone = String(phone || "").trim();
  if (!cleanPhone) return;
  const settings = deps.settings || await appSettings.getAllSettings().catch(() => ({ company_name: "FAZ NETWORK" }));
  const company = settings.company_name || "FAZ NETWORK";
  const msg = `🎉 Congratulations ${referrerName || "Subscriber"}! You earned a ৳${Number(bonusAmount).toFixed(0)} referral bonus in your ${company} wallet! New wallet balance: ৳${Number(balanceAfter).toFixed(2)}.`;
  try {
    const wa = deps.whatsappService || require("./whatsappService");
    const r = await wa.sendMessage({ to: cleanPhone, message: msg, event: "referral_bonus_credited", userType: "pppoe" });
    if (r && r.success !== false) return;
  } catch (_) {}
  try {
    const sms = deps.smsService || require("./smsService");
    await sms.sendSms({ to: cleanPhone, message: msg, event: "referral_bonus_credited", userType: "pppoe" });
  } catch (_) {}
}

/**
 * Atomically credit the referrer's wallet when a referred customer completes
 * their first qualifying payment/activation. Strictly idempotent: each referred
 * customer can trigger at most ONE referral bonus ever.
 */
async function creditReferralBonusIfEligible({
  referredCustomerId,
  paymentAmount = 0,
  withTransaction = db.withTransaction.bind(db),
  settings = null,
  notify = notifyReferrerCredited
} = {}) {
  const referredId = Number(referredCustomerId);
  if (!Number.isSafeInteger(referredId) || referredId < 1) {
    return { credited: false, reason: "invalid_customer_id" };
  }

  const cfg = settings || await appSettings.getAllSettings().catch(() => ({}));
  if (!appSettings.bool(cfg.referral_enabled ?? "true")) {
    return { credited: false, reason: "referral_disabled" };
  }

  const minPayment = Math.max(0, Number(cfg.referral_min_first_payment || 0));
  if (minPayment > 0 && Number(paymentAmount || 0) < minPayment) {
    return { credited: false, reason: "below_min_payment" };
  }

  const bonusAmount = resolveBonusAmount(cfg);
  const idempotencyKey = `referral-bonus:${referredId}`;

  const result = await withTransaction(async (tx) => {
    const refRes = await tx.query(
      "SELECT * FROM customer_referrals WHERE referred_customer_id=$1 FOR UPDATE",
      [referredId]
    );
    const ref = refRes.rows?.[0];
    if (!ref) return { credited: false, reason: "no_referral_record" };
    if (ref.status !== "pending") return { credited: false, reason: "already_processed", status: ref.status };
    if (Number(ref.referrer_customer_id) === referredId) {
      return { credited: false, reason: "self_referral_blocked" };
    }

    const referrerRes = await tx.query(
      "SELECT id, full_name, username, phone, whatsapp_phone, wallet_balance FROM customers WHERE id=$1 FOR UPDATE",
      [ref.referrer_customer_id]
    );
    const referrer = referrerRes.rows?.[0];
    if (!referrer) return { credited: false, reason: "referrer_not_found" };

    // Idempotency guard on wallet ledger
    const existingTx = await tx.query(
      "SELECT id, amount, balance_after FROM customer_wallet_transactions WHERE customer_id=$1 AND idempotency_key=$2 LIMIT 1",
      [referrer.id, idempotencyKey]
    );
    if (existingTx.rows?.length) {
      await tx.query(
        "UPDATE customer_referrals SET status='credited', credited_transaction_id=$2, credited_at=COALESCE(credited_at, NOW()) WHERE id=$1",
        [ref.id, existingTx.rows[0].id]
      );
      return { credited: false, reason: "already_credited_idempotent", transactionId: existingTx.rows[0].id };
    }

    const prevBalance = Number(referrer.wallet_balance || 0);
    const nextBalance = Number((prevBalance + bonusAmount).toFixed(2));
    await tx.query("UPDATE customers SET wallet_balance=$2, updated_at=NOW() WHERE id=$1", [referrer.id, nextBalance]);

    const txIns = await tx.query(
      `INSERT INTO customer_wallet_transactions
         (customer_id, type, amount, balance_after, note, created_by, idempotency_key, created_at)
       VALUES ($1, 'referral_bonus', $2, $3, $4, 'referral-system', $5, NOW())
       RETURNING id`,
      [referrer.id, bonusAmount, nextBalance, `Referral bonus for referring customer #${referredId}`, idempotencyKey]
    );
    const txId = txIns.rows[0].id;

    await tx.query(
      `UPDATE customer_referrals
          SET status='credited', bonus_amount=$2, credited_transaction_id=$3, credited_at=NOW()
        WHERE id=$1`,
      [ref.id, bonusAmount, txId]
    );

    return {
      credited: true,
      referrerId: Number(referrer.id),
      referrerName: referrer.full_name || referrer.username,
      referrerPhone: referrer.whatsapp_phone || referrer.phone || "",
      bonusAmount,
      balanceAfter: nextBalance,
      transactionId: txId
    };
  });

  if (result.credited && typeof notify === "function") {
    void Promise.resolve(notify({
      phone: result.referrerPhone,
      referrerName: result.referrerName,
      bonusAmount: result.bonusAmount,
      balanceAfter: result.balanceAfter
    })).catch(() => {});
  }

  return result;
}

async function getCustomerReferralSummary(customerId, { query = db.query.bind(db), settings = null } = {}) {
  const id = Number(customerId);
  const cfg = settings || await appSettings.getAllSettings().catch(() => ({}));
  const enabled = appSettings.bool(cfg.referral_enabled ?? "true");
  const bonusAmount = resolveBonusAmount(cfg);
  const code = await ensureCustomerReferralCode(id, { query });

  const listRes = await query(
    `SELECT r.id, r.status, r.bonus_amount, r.created_at, r.credited_at,
            COALESCE(c.full_name, c.username, 'Subscriber') AS referred_name
       FROM customer_referrals r
       LEFT JOIN customers c ON c.id = r.referred_customer_id
      WHERE r.referrer_customer_id = $1
      ORDER BY r.created_at DESC
      LIMIT 25`,
    [id]
  );
  const rows = listRes.rows || [];
  const totalReferrals = rows.length;
  const creditedReferrals = rows.filter((r) => r.status === "credited").length;
  const pendingReferrals = rows.filter((r) => r.status === "pending").length;
  const totalEarned = Number(
    rows.filter((r) => r.status === "credited").reduce((sum, r) => sum + Number(r.bonus_amount || 0), 0).toFixed(2)
  );

  return {
    enabled,
    bonusAmount,
    minFirstPayment: Math.max(0, Number(cfg.referral_min_first_payment || 0)),
    referralCode: code,
    totalReferrals,
    creditedReferrals,
    pendingReferrals,
    totalEarned,
    recent: rows
  };
}

module.exports = {
  MIN_REFERRAL_BONUS,
  normalizeReferralCode,
  resolveBonusAmount,
  ensureCustomerReferralCode,
  attachReferralOnCustomerCreate,
  creditReferralBonusIfEligible,
  getCustomerReferralSummary
};

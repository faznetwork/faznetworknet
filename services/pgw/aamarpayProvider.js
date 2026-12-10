"use strict";

const SANDBOX_BASE = "https://sandbox.aamarpay.com";
const LIVE_BASE = "https://secure.aamarpay.com";

function getBaseUrl(sandbox) {
  return sandbox ? SANDBOX_BASE : LIVE_BASE;
}

function assertConfig(config) {
  if (!config?.storeId || !config?.signatureKey) {
    throw Object.assign(new Error("aamarpay store credentials are not configured."), { statusCode: 503 });
  }
}

async function initiateCheckout({ session, customer = {}, callbackUrls, config, fetchImpl = config?.fetchImpl || globalThis.fetch }) {
  assertConfig(config);
  const base = getBaseUrl(config.sandbox);
  const payload = {
    store_id: config.storeId,
    signature_key: config.signatureKey,
    tran_id: session.tran_id,
    success_url: callbackUrls.success,
    fail_url: callbackUrls.fail,
    cancel_url: callbackUrls.cancel,
    amount: Number(session.amount).toFixed(2),
    currency: session.currency || "BDT",
    desc: session.purpose === "wallet_topup" ? "Wallet Top-Up" : session.purpose === "hotspot_voucher" ? "Hotspot Wi-Fi Package" : "Broadband Internet Bill",
    cus_name: String(customer.name || customer.username || "Subscriber").slice(0, 80),
    cus_email: String(customer.email || "billing@subscriber.local").slice(0, 120),
    cus_add1: String(customer.address || "Bangladesh").slice(0, 120),
    cus_city: String(customer.city || "Bangladesh").slice(0, 60),
    cus_country: "Bangladesh",
    cus_phone: String(customer.phone || "01700000000").slice(0, 24),
    type: "json"
  };

  const res = await fetchImpl(`${base}/jsonpost.php`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.payment_url) {
    throw Object.assign(new Error(data.error || "aamarpay session initiation failed."), { statusCode: 502 });
  }
  return {
    checkoutUrl: data.payment_url,
    gatewayPaymentId: session.tran_id,
    raw: data
  };
}

async function verifyPayment({ session, callbackParams = {}, config, fetchImpl = globalThis.fetch }) {
  assertConfig(config);
  const base = getBaseUrl(config.sandbox);
  const qs = new URLSearchParams({
    request_id: session.tran_id,
    store_id: config.storeId,
    signature_key: config.signatureKey,
    type: "json"
  });
  const res = await fetchImpl(`${base}/api/v1/trxcheck/request.php?${qs.toString()}`, {
    method: "GET",
    headers: { Accept: "application/json" }
  });
  const data = await res.json().catch(() => ({}));
  const payStatus = String(data.pay_status || "").toUpperCase();
  const tranMatches = String(data.mer_txnid || "") === String(session.tran_id);
  const amountMatches = Math.round(Number(data.amount || 0) * 100) === Math.round(Number(session.amount) * 100);

  if (!res.ok || payStatus !== "SUCCESSFUL" || !tranMatches || !amountMatches) {
    return { verified: false, status: "failed", reason: payStatus !== "SUCCESSFUL" ? "not_successful" : !tranMatches ? "tran_mismatch" : "amount_mismatch", raw: { ...callbackParams, verify: data } };
  }

  return {
    verified: true,
    status: "completed",
    gatewayPaymentId: String(data.pg_txnid || session.tran_id),
    gatewayTrxId: String(data.pg_txnid || data.bank_trxid || session.tran_id),
    amount: Number(data.amount),
    raw: data
  };
}

module.exports = {
  id: "aamarpay",
  label: "aamarpay (MFS / Cards)",
  initiateCheckout,
  verifyPayment
};

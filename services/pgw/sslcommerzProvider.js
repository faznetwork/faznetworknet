"use strict";

const SANDBOX_BASE = "https://sandbox.sslcommerz.com";
const LIVE_BASE = "https://securepay.sslcommerz.com";

function getBaseUrl(sandbox) {
  return sandbox ? SANDBOX_BASE : LIVE_BASE;
}

function assertConfig(config) {
  if (!config?.storeId || !config?.storePasswd) {
    throw Object.assign(new Error("SSLCommerz store credentials are not configured."), { statusCode: 503 });
  }
}

async function initiateCheckout({ session, customer = {}, callbackUrls, config, fetchImpl = config?.fetchImpl || globalThis.fetch }) {
  assertConfig(config);
  const base = getBaseUrl(config.sandbox);
  const form = new URLSearchParams({
    store_id: config.storeId,
    store_passwd: config.storePasswd,
    total_amount: Number(session.amount).toFixed(2),
    currency: session.currency || "BDT",
    tran_id: session.tran_id,
    success_url: callbackUrls.success,
    fail_url: callbackUrls.fail,
    cancel_url: callbackUrls.cancel,
    ipn_url: callbackUrls.ipn,
    shipping_method: "NO",
    product_name: session.purpose === "wallet_topup" ? "Wallet Top-Up" : session.purpose === "hotspot_voucher" ? "Hotspot Wi-Fi Package" : "Broadband Internet Bill",
    product_category: "Internet Service",
    product_profile: "non-physical-goods",
    cus_name: String(customer.name || customer.username || "Subscriber").slice(0, 80),
    cus_email: String(customer.email || "billing@subscriber.local").slice(0, 120),
    cus_add1: String(customer.address || "Bangladesh").slice(0, 120),
    cus_city: String(customer.city || "Bangladesh").slice(0, 60),
    cus_country: "Bangladesh",
    cus_phone: String(customer.phone || "01700000000").slice(0, 24)
  });

  const res = await fetchImpl(`${base}/gwprocess/v4/api.php`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString()
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || String(data.status || "").toUpperCase() !== "SUCCESS" || !data.GatewayPageURL) {
    throw Object.assign(new Error(data.failedreason || "SSLCommerz session initiation failed."), { statusCode: 502 });
  }
  return {
    checkoutUrl: data.GatewayPageURL,
    gatewayPaymentId: data.sessionkey || null,
    raw: data
  };
}

async function verifyPayment({ session, callbackParams = {}, config, fetchImpl = globalThis.fetch }) {
  assertConfig(config);
  const valId = String(callbackParams.val_id || "").trim();
  if (!valId) {
    return { verified: false, status: "failed", reason: "missing_val_id", raw: callbackParams };
  }
  const base = getBaseUrl(config.sandbox);
  const qs = new URLSearchParams({
    val_id: valId,
    store_id: config.storeId,
    store_passwd: config.storePasswd,
    format: "json"
  });
  const res = await fetchImpl(`${base}/validator/api/validationserverAPI.php?${qs.toString()}`, {
    method: "GET",
    headers: { Accept: "application/json" }
  });
  const data = await res.json().catch(() => ({}));
  const status = String(data.status || "").toUpperCase();
  const validStatus = status === "VALID" || status === "VALIDATED";
  const tranMatches = String(data.tran_id || "") === String(session.tran_id);
  const amountMatches = Math.round(Number(data.amount || 0) * 100) === Math.round(Number(session.amount) * 100);

  if (!res.ok || !validStatus || !tranMatches || !amountMatches) {
    return { verified: false, status: "failed", reason: !validStatus ? "invalid_status" : !tranMatches ? "tran_mismatch" : "amount_mismatch", raw: data };
  }

  return {
    verified: true,
    status: "completed",
    gatewayPaymentId: valId,
    gatewayTrxId: String(data.bank_tran_id || data.val_id || session.tran_id),
    amount: Number(data.amount),
    raw: data
  };
}

module.exports = {
  id: "sslcommerz",
  label: "SSLCommerz (Cards / MFS / NetBanking)",
  initiateCheckout,
  verifyPayment
};

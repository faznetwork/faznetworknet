"use strict";

const SANDBOX_BASE = "https://tokenized.sandbox.bka.sh/v1.2.0-beta";
const LIVE_BASE = "https://tokenized.pay.bka.sh/v1.2.0-beta";

function getBaseUrl(sandbox) {
  return sandbox ? SANDBOX_BASE : LIVE_BASE;
}

function assertConfig(config) {
  if (!config?.appKey || !config?.appSecret || !config?.username || !config?.password) {
    throw Object.assign(new Error("bKash Tokenized Checkout credentials are not fully configured."), { statusCode: 503 });
  }
}

async function grantToken({ config, fetchImpl = config?.fetchImpl || globalThis.fetch }) {
  assertConfig(config);
  const base = getBaseUrl(config.sandbox);
  const res = await fetchImpl(`${base}/tokenized/checkout/token/grant`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      username: config.username,
      password: config.password
    },
    body: JSON.stringify({ app_key: config.appKey, app_secret: config.appSecret })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id_token) {
    throw Object.assign(new Error(data.statusMessage || data.msg || "bKash token grant failed."), { statusCode: 502 });
  }
  return data.id_token;
}

async function initiateCheckout({ session, customer = {}, callbackUrls, config, fetchImpl = globalThis.fetch }) {
  const idToken = await grantToken({ config, fetchImpl });
  const base = getBaseUrl(config.sandbox);
  const payerRef = String(customer.phone || customer.username || session.mac_address || session.tran_id).slice(0, 50);
  const res = await fetchImpl(`${base}/tokenized/checkout/create`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: idToken,
      "X-APP-Key": config.appKey
    },
    body: JSON.stringify({
      mode: "0011",
      payerReference: payerRef || "subscriber",
      callbackURL: callbackUrls.success,
      amount: Number(session.amount).toFixed(2),
      currency: "BDT",
      intent: "sale",
      merchantInvoiceNumber: session.tran_id
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.bkashURL || !data.paymentID) {
    throw Object.assign(new Error(data.statusMessage || "bKash checkout creation failed."), { statusCode: 502 });
  }
  return {
    checkoutUrl: data.bkashURL,
    gatewayPaymentId: data.paymentID,
    raw: data
  };
}

async function verifyPayment({ session, callbackParams = {}, config, fetchImpl = globalThis.fetch }) {
  const cbStatus = String(callbackParams.status || "").trim().toLowerCase();
  if (cbStatus === "cancel") {
    return { verified: false, status: "cancelled", raw: callbackParams };
  }
  if (cbStatus === "failure" || cbStatus === "failed") {
    return { verified: false, status: "failed", raw: callbackParams };
  }
  const paymentID = String(session.gateway_payment_id || "").trim();
  if (!paymentID || (callbackParams.paymentID && callbackParams.paymentID !== paymentID)) {
    return { verified: false, status: "failed", reason: "missing_payment_id", raw: callbackParams };
  }

  const idToken = await grantToken({ config, fetchImpl });
  const base = getBaseUrl(config.sandbox);
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: idToken,
    "X-APP-Key": config.appKey
  };

  let res = await fetchImpl(`${base}/tokenized/checkout/execute`, {
    method: "POST",
    headers,
    body: JSON.stringify({ paymentID })
  });
  let data = await res.json().catch(() => ({}));

  // Fallback to query API if execute indicates already executed or ambiguous state
  if (String(data.transactionStatus || "") !== "Completed") {
    const qRes = await fetchImpl(`${base}/tokenized/checkout/payment/status`, {
      method: "POST",
      headers,
      body: JSON.stringify({ paymentID })
    });
    const qData = await qRes.json().catch(() => ({}));
    if (qRes.ok && String(qData.transactionStatus || "") === "Completed") {
      res = qRes;
      data = qData;
    }
  }

  const completed = String(data.transactionStatus || "") === "Completed";
  const matches = require("./settlement").reconciles(
    {...session,provider:"bkash_tokenized"},
    {verified:true,raw:data,gatewayPaymentId:paymentID,gatewayTrxId:data.trxID}
  );
  if (!res.ok || !matches) {
    return {verified:false,status:"failed",reason:completed ? "settlement_mismatch" : "not_completed",raw:data};
  }

  return {
    verified: true,
    status: "completed",
    gatewayPaymentId: paymentID,
    gatewayTrxId: String(data.trxID),
    amount: Number(data.amount),
    raw: data
  };
}

module.exports = {
  id: "bkash_tokenized",
  label: "bKash Online Checkout",
  grantToken,
  initiateCheckout,
  verifyPayment
};

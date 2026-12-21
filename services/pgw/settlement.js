"use strict";

function cents(value) {
  if (!["number","string"].includes(typeof value) || !/^\d{1,10}(?:\.\d{1,2})?$/.test(String(value))) return null;
  const [whole,fraction=""] = String(value).split(".");
  return Number(whole)*100 + Number(fraction.padEnd(2,"0"));
}

// Check the provider response against the stored checkout again under the row lock.
function reconciles(session, result) {
  const data = result?.raw;
  if (!result?.verified || !data || !session.tran_id || session.currency !== "BDT" ||
      !(cents(session.amount)>0) || cents(data.amount)!==cents(session.amount) ||
      String(data.currency ?? data.currency_type ?? "").toUpperCase()!==session.currency) return false;
  const external = result.gatewayTrxId;
  if (typeof external!=="string" || !external.trim() || external.trim()!==external || external.length>160) return false;
  switch (session.provider) {
    case "bkash_tokenized":
      return !!session.gateway_payment_id && session.gateway_payment_id===result.gatewayPaymentId &&
        data.paymentID===session.gateway_payment_id && data.merchantInvoiceNumber===session.tran_id &&
        data.trxID===external && data.transactionStatus==="Completed";
    case "sslcommerz":
      return ["VALID","VALIDATED"].includes(String(data.status).toUpperCase()) && data.tran_id===session.tran_id && external===(data.bank_tran_id || data.val_id) &&
        (!data.val_id || data.val_id===result.gatewayPaymentId);
    case "aamarpay":
      return String(data.pay_status).toUpperCase()==="SUCCESSFUL" && data.mer_txnid===session.tran_id && external===(data.pg_txnid || data.bank_trxid);
    default: return false;
  }
}
module.exports = { reconciles };
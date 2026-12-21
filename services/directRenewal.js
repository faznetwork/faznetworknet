"use strict";
const db = require("../db");
const crypto = require("node:crypto");
const tenants = require("./tenantContext");
const renewal = require("./renewalService");
const provisioning = require("./pgwProvisioning");

function reject(message, statusCode = 409) {
  throw Object.assign(new Error(message), {statusCode});
}

// The legacy cash form has no key. Deduplicate one implicit payment per
// customer per Dhaka day. Multiple intentional payments can use distinct keys.
async function record({id, username, popIds, amount, method, trxId, key, actor}) {
  const tenant = tenants.requireTenantId();
  const supplied = String(trxId ?? "").trim().toUpperCase();
  const explicit = String(key ?? "").trim();
  if (explicit && !/^[a-zA-Z0-9._:-]{1,120}$/.test(explicit)) reject("Invalid renewal key.",400);
  if (!["cash","bkash","nagad","rocket"].includes(method) || (method !== "cash" && !supplied))
    reject("Valid payment method and transaction reference required.",400);
  if (supplied.length > 100 || /[\x00-\x1f]/.test(supplied)) reject("Invalid transaction reference.",400);
  if (!id && !username) reject("Customer required.",400);
  const result = await db.withTransaction(async client => {
    const customer = (await client.query(
      `SELECT c.*, p.plan_name,p.profile_name,p.duration_months,p.price AS plan_price
         FROM customers c LEFT JOIN packages p ON p.tenant_id=$1 AND LOWER(p.plan_name)=LOWER(c.package_name)
        WHERE c.tenant_id=$1 AND ($2::bigint IS NULL OR c.id=$2)
          AND ($3::text IS NULL OR LOWER(c.username)=LOWER($3))
          AND ($4::bigint[] IS NULL OR c.pop_id=ANY($4))
        LIMIT 1 FOR UPDATE OF c`,[tenant,id ?? null,username ?? null,popIds])).rows[0];
    if (!customer) reject("Customer not found.",404);
    const automatic = method === "cash" && (!supplied || /^CASH-RENEW-\d{13}$/.test(supplied));
    const requestKey = explicit ? "key:"+explicit : automatic ? "daily:"+customer.id+":"+renewal.dhakaDate() : "trx:"+supplied;
    const prior = (await client.query(
      `SELECT trx_id,channel,amount,renewal_customer_id,renewal_expiry::text AS expiry
         FROM transactions WHERE tenant_id=$1 AND renewal_key=$2`,[tenant,requestKey])).rows[0];
    if (prior) {
      if (String(prior.renewal_customer_id)!==String(customer.id) || prior.channel!==method ||
          (amount != null && Number(prior.amount)!==Number(amount)) || (supplied && (!automatic || explicit) && prior.trx_id!==supplied))
        reject("Renewal key belongs to a different payment.");
      return {customer,amount:Number(prior.amount),trxId:prior.trx_id,newExpDate:prior.expiry,replayed:true};
    }
    const price = Number(amount == null ? customer.monthly_bill ?? customer.plan_price : customer.plan_price ?? customer.monthly_bill);
    if (!(price>0) || !Number.isFinite(price) || (amount != null && Number(amount)!==price))
      reject("Payment amount must exactly match the current bill.",400);
    const profile = customer.profile_name || customer.profile;
    if (!profile || /^EXPIRED(-PROFILE)?$/i.test(profile)) reject("Customer package profile is missing or expired.");
    const newExpDate = renewal.cycleExpiry(customer.expiration_date,{...customer,durationMonths:customer.duration_months ?? 1});
    const ref = supplied || ("CASH-"+crypto.randomUUID().toUpperCase());
    const token = crypto.randomUUID();
    await client.query(
      `INSERT INTO transactions(tenant_id,channel,trx_id,amount,status,matched_username,sender_phone,used,
          claim_flow,service_type,claimed_by,claimed_at,renewal_key,renewal_customer_id,renewal_expiry)
       VALUES($1,$2,$3,$4,'PAID',$5,$6,TRUE,'pppoe','pppoe',$7,NOW(),$8,$9,$10)`,
      [tenant,method,ref,price,customer.username,customer.phone,actor,requestKey,customer.id,newExpDate]);
    await require("../controllers/paymentController").persistCustomerRenewal(client.query.bind(client),
      {...customer,plan_name:customer.package_name,price:customer.monthly_bill ?? price},
      {profile,expiration:newExpDate,comment:"EXP: "+newExpDate,token});
    return {customer,amount:price,trxId:ref,newExpDate,token,replayed:false};
  }).catch(error=>{
    if (error.code==="23505") reject("Transaction reference or renewal key already recorded.");
    throw error;
  });
  if (!result.replayed) result.provisioningPending = !await provisioning.attempt(result.customer.id,result.token);
  else result.provisioningPending = !!result.customer.pending_pgw_sync;
  return result;
}
module.exports = {record};

"use strict";
const db = require("../db");
const tenants = require("./tenantContext");
const renewal = require("./renewalService");

// The payment transaction installs a pending token and reserves the first attempt.
// Only the matching payment may acknowledge it. Retries always read current service state.
async function provision(customer, database = db, router) {
  const tenant = tenants.requireTenantId();
  if (Number(customer.tenant_id) !== tenant) throw new Error("Invalid provisioning tenant");
  const service = router ?? await require("../controllers/customerController").getCustomerRouterService({
    ...customer, router_id:customer.target_router_id ?? customer.router_id
  });
  await renewal.applyRouterRenewal(service, customer.username, {
    password: customer.password, profile: customer.profile, staticIp: customer.static_ip ?? null,
    comment: "EXP: " + renewal.normalizeDate(customer.expiration_date)
  });
  await database.query(
    "UPDATE customers SET pending_pgw_sync=NULL, pgw_retry_at=NULL, provisioning_status='provisioned' WHERE tenant_id=$1 AND id=$2 AND pending_pgw_sync=$3",
    [tenant, customer.id, customer.pending_pgw_sync]);
}

// Serialize paid profile changes against expiry and newer renewals. This is a
// separate transaction: a router outage must never roll back the payment.
async function syncPending(id, token, database = db) {
  const tenant = tenants.requireTenantId();
  if (!token) throw new Error("Missing renewal token");
  return database.withTransaction(async client => {
    const { rows } = await client.query(
      `SELECT c.id,c.tenant_id,c.username,c.password,c.profile,c.static_ip,c.expiration_date,c.pending_pgw_sync,
              c.pop_id,COALESCE(p.router_id::text,NULLIF(BTRIM(c.router_id::text),'')) AS target_router_id
         FROM customers c LEFT JOIN public.pops p ON p.id=c.pop_id AND p.tenant_id=$1
        WHERE c.tenant_id=$1 AND c.id=$2 AND c.pending_pgw_sync=$3
          AND c.status='active' AND c.billing_status='paid'
          AND c.expiration_date>(NOW() AT TIME ZONE 'Asia/Dhaka')::date FOR UPDATE OF c`,
      [tenant,id,token]);
    if (!rows[0]) return;
    await provision(rows[0], client);
  });
}

async function attempt(id, token) {
  try { await syncPending(id, token); return true; }
  catch { console.warn("[Renewal] Router sync queued for retry", id); return false; }
}

async function retry(database = db, router) {
  const tenant = tenants.requireTenantId();
  const due = await database.query(
    "SELECT id FROM customers WHERE tenant_id=$1 AND pending_pgw_sync IS NOT NULL AND pgw_retry_at<=NOW() AND status='active' AND billing_status='paid' AND expiration_date>(NOW() AT TIME ZONE 'Asia/Dhaka')::date ORDER BY pgw_retry_at LIMIT 25",
    [tenant]);
  for (const { id } of due.rows) {
    const claim = await database.query(
      `UPDATE customers SET pgw_retry_at=NOW()+INTERVAL '5 minutes'
       WHERE tenant_id=$1 AND id=$2 AND pending_pgw_sync IS NOT NULL AND pgw_retry_at<=NOW()
       AND status='active' AND billing_status='paid' AND expiration_date>(NOW() AT TIME ZONE 'Asia/Dhaka')::date
       RETURNING id, tenant_id, username, password, profile, static_ip, expiration_date, pending_pgw_sync,
       COALESCE((SELECT p.router_id::text FROM public.pops p WHERE p.id=customers.pop_id AND p.tenant_id=$1),
                NULLIF(BTRIM(customers.router_id::text), '')) AS target_router_id`,
      [tenant, id]);
    if (!claim.rows.length) continue;
    try {
      if (router) await provision(claim.rows[0], database, router);
      else await syncPending(id, claim.rows[0].pending_pgw_sync, database);
    }
    catch (err) { console.warn("[PGW] Provisioning still pending", id, err.message); }
  }
}

module.exports = { provision, retry, syncPending, attempt };

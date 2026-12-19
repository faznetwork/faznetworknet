"use strict";
const db = require("../db");
const { parseTargetRouterId } = require("../utils/targetRouterId");
const tenants = require("./tenantContext");
const renewal = require("./renewalService");

// The payment transaction installs a pending token and reserves the first attempt.
// Only the matching payment may acknowledge it. Retries always read current service state.
async function provision(customer, database = db, router) {
  const tenant = tenants.requireTenantId();
  if (Number(customer.tenant_id) !== tenant) throw new Error("Invalid provisioning tenant");
  const service = router ?? await require("./mikrotikService").getMikroTikService(parseTargetRouterId(customer.target_router_id));
  await renewal.applyRouterRenewal(service, customer.username, {
    password: customer.password, profile: customer.profile, staticIp: customer.static_ip ?? null,
    comment: "EXP: " + renewal.normalizeDate(customer.expiration_date)
  });
  await database.query(
    "UPDATE customers SET pending_pgw_sync=NULL, pgw_retry_at=NULL WHERE tenant_id=$1 AND id=$2 AND pending_pgw_sync=$3",
    [tenant, customer.id, customer.pending_pgw_sync]);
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
    try { await provision(claim.rows[0], database, router); }
    catch (err) { console.warn("[PGW] Provisioning still pending", id, err.message); }
  }
}

module.exports = { provision, retry };

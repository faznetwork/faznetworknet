"use strict";

// PR3: SaaS self-service billing (root-scoped).
// tenant_invoices / tenant_billing_events / tenant_usage_snapshots are ROOT
// platform tables like tenant_subscription_payments: tenant_id names the
// SUBJECT tenant, not the ALS workspace, so they are deliberately NOT in
// tenantSqlScope (registering them would rewrite root/callback queries to
// tenant_id=1 and break fulfilment). Every query below binds tenant_id
// explicitly and runs unscoped where the ALS tenant differs.

const crypto = require("node:crypto");
const db = require("../db");
const tenantContext = require("./tenantContext");
const { invalidateTenantCache } = require("../middleware/tenantResolver");

const DAY_MS = 86400000;

function cents(value) {
  return Math.round(Number(value || 0) * 100);
}
function taka(c) {
  return Math.round(Number(c || 0)) / 100;
}
function err(message, statusCode = 400, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

// Pure proration quote. Renew = full plan price, expiry extends.
// Upgrade/downgrade = switch now, credit for unused days of current plan,
// fresh validity window from payment.
function quotePlanChange({ tenant, plan, now = new Date() } = {}) {
  if (!tenant || !plan) throw err("Tenant and plan are required.");
  const validityDays = Math.max(1, Number.parseInt(String(plan.validity_days || 30), 10) || 30);
  const priceCents = cents(plan.monthly_price);
  if (priceCents <= 0) throw err("Selected plan is not available for self-service billing.", 400, "PLAN_UNAVAILABLE");
  const currentFeeCents = cents(tenant.monthly_fee);
  const expiresAt = tenant.expires_at ? new Date(tenant.expires_at) : null;
  const remainingDays = expiresAt && Number.isFinite(expiresAt.getTime())
    ? Math.max(0, Math.ceil((expiresAt.getTime() - now.getTime()) / DAY_MS))
    : 0;
  const samePlan = Number(tenant.plan_id || 0) === Number(plan.id);
  const kind = samePlan ? "renew" : (priceCents >= currentFeeCents ? "upgrade" : "downgrade");
  let creditCents = 0;
  if (!samePlan && remainingDays > 0 && currentFeeCents > 0) {
    const cappedRemaining = Math.min(remainingDays, validityDays);
    creditCents = Math.min(priceCents, Math.round((currentFeeCents * cappedRemaining) / validityDays));
  }
  const totalCents = Math.max(0, priceCents - creditCents);
  return {
    kind,
    planId: Number(plan.id),
    planName: plan.name,
    validityDays,
    remainingDays,
    subtotalCents: priceCents,
    prorationCreditCents: creditCents,
    totalCents,
    total: taka(totalCents)
  };
}

// Dunning stage for a tenant expiry. Positive = days left.
function dunningStage(expiresAt, now = new Date()) {
  if (!expiresAt) return null;
  const diffDays = Math.ceil((new Date(expiresAt).getTime() - now.getTime()) / DAY_MS);
  if (diffDays <= -7) return { stage: "suspend", days: diffDays };
  if (diffDays <= -3) return { stage: "grace_3", days: diffDays };
  if (diffDays <= 0) return { stage: "expired_0", days: diffDays };
  if (diffDays <= 3) return { stage: "warn_3", days: diffDays };
  if (diffDays <= 7) return { stage: "warn_7", days: diffDays };
  return null;
}

async function recordEvent(client, { tenantId, invoiceId = null, eventType, stage = null, channel = null, periodKey = null, message = null, meta = {} }) {
  const q = client?.query ? client.query.bind(client) : db.query.bind(db);
  const res = await q(
    `INSERT INTO tenant_billing_events (tenant_id, invoice_id, event_type, stage, channel, period_key, message, meta_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
     ON CONFLICT (tenant_id, event_type, stage, channel, period_key)
       WHERE stage IS NOT NULL AND period_key IS NOT NULL
     DO NOTHING RETURNING id`,
    [tenantId, invoiceId, eventType, stage, channel, periodKey, message, JSON.stringify(meta || {})]
  );
  return res.rows?.[0] || null;
}

async function getTenantAndPlan(tenantId, planId, query) {
  const t = await query("SELECT * FROM tenants WHERE id = $1 LIMIT 1", [tenantId]);
  const tenant = t.rows?.[0];
  if (!tenant) throw err("Tenant not found.", 404);
  if (tenant.is_root) throw err("Root tenant does not need a subscription.", 400, "ROOT_TENANT");
  const parsedPlanId = Number(planId || 0);
  if (!Number.isInteger(parsedPlanId) || parsedPlanId < 1) {
    throw err("Select an active paid plan to continue.", 400, "PLAN_UNAVAILABLE");
  }
  const p = await query("SELECT * FROM saas_plans WHERE id = $1 LIMIT 1", [parsedPlanId]);
  const plan = p.rows?.[0] || null;
  if (!plan || !plan.is_active || plan.is_trial || Number(plan.monthly_price || 0) <= 0) {
    throw err("Selected plan is not available for self-service billing.", 400, "PLAN_UNAVAILABLE");
  }
  if (plan.is_custom) {
    throw err("Custom plans are arranged with the platform team.", 400, "CUSTOM_PLAN");
  }
  const [custCountRes, routerCountRes] = await Promise.all([
    query("SELECT COUNT(*)::int AS cnt FROM customers WHERE tenant_id = $1", [tenantId]),
    query("SELECT COUNT(*)::int AS cnt FROM router_devices WHERE tenant_id = $1", [tenantId])
  ]);
  const currentCustomers = Number(custCountRes.rows?.[0]?.cnt || 0);
  const currentRouters = Number(routerCountRes.rows?.[0]?.cnt || 0);
  if ((plan.max_customers != null && currentCustomers > Number(plan.max_customers)) ||
      (plan.max_routers != null && currentRouters > Number(plan.max_routers))) {
    throw err(
      `Plan "${plan.name}" capacity (${plan.max_customers ?? "unlimited"} customers, ${plan.max_routers} routers) is smaller than your current usage (${currentCustomers} customers, ${currentRouters} routers).`,
      400,
      "PLAN_CAPACITY_EXCEEDED"
    );
  }
  return { tenant, plan };
}

async function createInvoice(tenantId, planId, deps = {}) {
  const dbModule = deps.db || db;
  return tenantContext.runUnscoped(() =>
    dbModule.withTransaction(async (client) => {
      const { tenant, plan } = await getTenantAndPlan(tenantId, planId, client.query.bind(client));
      const quote = quotePlanChange({ tenant, plan, now: deps.now || new Date() });
      // One open invoice per tenant+kind: void stale pending ones.
      await client.query(
        "UPDATE tenant_invoices SET status = 'void', updated_at = NOW() WHERE tenant_id = $1 AND status = 'pending' AND kind = $2",
        [tenantId, quote.kind]
      );
      const periodStart = new Date();
      const periodEnd = new Date(periodStart.getTime() + quote.validityDays * DAY_MS);
      const ins = await client.query(
        `INSERT INTO tenant_invoices
           (tenant_id, plan_id, plan_name, kind, period_start, period_end, days,
            subtotal_cents, proration_credit_cents, total_cents, status, due_at, snapshot_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',$5,$11::jsonb)
         RETURNING *`,
        [
          tenantId, quote.planId, quote.planName, quote.kind, periodStart, periodEnd,
          quote.validityDays, quote.subtotalCents, quote.prorationCreditCents,
          quote.totalCents,
          JSON.stringify({ quote, tenantSlug: tenant.slug, maxCustomers: plan.max_customers ?? null, maxRouters: plan.max_routers ?? null })
        ]
      );
      const invoice = ins.rows[0];
      const number = `SAAS-${new Date().getFullYear()}${String(new Date().getMonth() + 1).padStart(2, "0")}-${String(invoice.id).padStart(6, "0")}`;
      const upd = await client.query(
        "UPDATE tenant_invoices SET invoice_number = $2, updated_at = NOW() WHERE id = $1 RETURNING *",
        [invoice.id, number]
      );
      await recordEvent(client, {
        tenantId, invoiceId: invoice.id, eventType: "invoice_created",
        message: `${quote.kind} invoice ${number} for ${quote.planName}`,
        meta: { totalCents: quote.totalCents, creditCents: quote.prorationCreditCents }
      });
      return { invoice: upd.rows[0], quote, tenant, plan };
    })
  );
}

// Idempotent: paying an already-paid invoice is a no-op success. Applies
// plan + quotas + expiry exactly once (invoice row lock + payment_ref unique).
async function markInvoicePaid(invoiceId, { method, ref, amountCents } = {}, deps = {}) {
  const apply = async (client) => {
    const invRes = await client.query("SELECT * FROM tenant_invoices WHERE id = $1 FOR UPDATE", [invoiceId]);
    const invoice = invRes.rows?.[0];
    if (!invoice) throw err("Invoice not found.", 404);
    if (invoice.status === "paid") return { invoice, alreadyPaid: true };
    if (invoice.status === "void") throw err("This invoice was voided. Create a new one.", 409, "INVOICE_VOID");
    if (amountCents !== undefined && Number(amountCents) !== Number(invoice.total_cents)) {
      throw err("Paid amount does not match the invoice total.", 400, "AMOUNT_MISMATCH");
    }
    const tRes = await client.query("SELECT * FROM tenants WHERE id = $1 FOR UPDATE", [invoice.tenant_id]);
    const tenant = tRes.rows?.[0];
    if (!tenant || tenant.is_root) throw err("Tenant not found.", 404);
    let plan = null;
    if (invoice.plan_id) {
      const p = await client.query("SELECT * FROM saas_plans WHERE id = $1 LIMIT 1", [invoice.plan_id]);
      plan = p.rows?.[0] || null;
    }
    if (Number(invoice.total_cents) === 0) {
      const validCredit = Number(invoice.proration_credit_cents || 0) > 0 && Number(invoice.subtotal_cents || 0) > 0;
      const validPaidPlan = plan && plan.is_active && !plan.is_trial && !plan.is_custom && Number(plan.monthly_price || 0) > 0;
      if (!validCredit || !validPaidPlan) {
        throw err("Zero-total settlement is only permitted when valid proration credit covers an active paid plan.", 400, "PLAN_UNAVAILABLE");
      }
    }
    const snap = invoice.snapshot_json && typeof invoice.snapshot_json === "object" ? invoice.snapshot_json : {};
    const days = Math.max(1, Number(invoice.days || 30));
    const extendFrom = invoice.kind === "renew" ? "GREATEST(expires_at, NOW())" : "NOW()";
    const nextStatus = tenant.status === "pending_invite" ? "pending_invite" : "active";
    const updTenant = await client.query(
      `UPDATE tenants SET
         plan_id = COALESCE($2, plan_id),
         plan_name = $3,
         monthly_fee = $4::numeric,
         max_customers = COALESCE($5, max_customers),
         max_routers = COALESCE($6, max_routers),
         expires_at = ${extendFrom} + ($7::text || ' days')::interval,
         status = $8, expiry_warned_at = NULL, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [
        invoice.tenant_id,
        invoice.plan_id || null,
        invoice.plan_name || tenant.plan_name,
        taka(invoice.subtotal_cents).toFixed(2),
        plan?.max_customers ?? snap.maxCustomers ?? null,
        plan?.max_routers ?? snap.maxRouters ?? null,
        String(days),
        nextStatus
      ]
    );
    const updInv = await client.query(
      `UPDATE tenant_invoices SET status = 'paid', paid_cents = total_cents,
         payment_method = $2, payment_ref = $3, paid_at = NOW(), updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [invoice.id, method || null, ref || null]
    );
    await client.query(
      `INSERT INTO tenant_subscription_payments (tenant_id, amount, days_added, note, created_by_user_id)
       VALUES ($1, $2::numeric, $3, $4, NULL)`,
      [invoice.tenant_id, taka(invoice.total_cents).toFixed(2), days,
       `Self-serve ${invoice.kind} ${invoice.invoice_number || invoice.id} via ${method || "manual"}${ref ? " ref " + ref : ""}`]
    );
    await recordEvent(client, {
      tenantId: invoice.tenant_id, invoiceId: invoice.id, eventType: "invoice_paid",
      message: `Paid via ${method || "manual"}`, meta: { ref: ref || null, totalCents: Number(invoice.total_cents) }
    });
    return { invoice: updInv.rows[0], tenant: updTenant.rows[0], alreadyPaid: false };
  };
  const result = deps.client
    ? await apply(deps.client)
    : await tenantContext.runUnscoped(() => (deps.db || db).withTransaction(apply));
  if (!result.alreadyPaid) invalidateTenantCache();
  return result;
}

// Strict MFS claim: exact TrxID + exact amount + reference == tenant slug,
// from the ROOT inbox (tenant_id=1). One transaction: claim + pay, or nothing.
async function claimMfsPayment(tenantId, invoiceId, trxId, deps = {}) {
  const cleanTrx = String(trxId || "").trim().toUpperCase();
  if (!cleanTrx) throw err("Enter the MFS Transaction ID (TrxID).", 400, "TRX_REQUIRED");
  const dbModule = deps.db || db;
  const result = await tenantContext.runUnscoped(() =>
    dbModule.withTransaction(async (client) => {
      const invRes = await client.query(
        "SELECT * FROM tenant_invoices WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
        [invoiceId, tenantId]
      );
      const invoice = invRes.rows?.[0];
      if (!invoice) throw err("Invoice not found.", 404);
      if (invoice.status === "paid") return { invoice, alreadyPaid: true };
      if (invoice.status === "void") throw err("This invoice was voided. Create a new one.", 409, "INVOICE_VOID");
      const tRes = await client.query("SELECT slug FROM tenants WHERE id = $1 LIMIT 1", [tenantId]);
      const slug = String(tRes.rows?.[0]?.slug || "").toLowerCase();
      const smsRes = await client.query(
        `SELECT * FROM mfs_sms_inbox
          WHERE tenant_id = 1 AND UPPER(TRIM(trx_id)) = $1
          ORDER BY id DESC LIMIT 1 FOR UPDATE`,
        [cleanTrx]
      );
      const sms = smsRes.rows?.[0];
      if (!sms) throw err("This TrxID was not received yet. Wait a minute after sending, then try again.", 404, "TRX_NOT_RECEIVED");
      if (sms.claimed_at) throw err("This TrxID has already been used.", 409, "TRX_USED");
      if (cents(sms.amount) !== Number(invoice.total_cents)) {
        throw err("The received amount does not match this invoice total exactly.", 400, "AMOUNT_MISMATCH");
      }
      if (String(sms.reference_user || "").trim().toLowerCase() !== slug) {
        throw err(`Reference must be your workspace slug: ${slug}`, 400, "REFERENCE_MISMATCH");
      }
      const claimed = await client.query(
        `UPDATE mfs_sms_inbox SET claimed_at = NOW(), claimed_by = $2, claim_flow = 'saas'
          WHERE id = $1 AND claimed_at IS NULL RETURNING id`,
        [sms.id, `saas:${slug}`]
      );
      if (!claimed.rows?.length) throw err("This TrxID has already been used.", 409, "TRX_USED");
      return markInvoicePaid(invoice.id, {
        method: `mfs_${sms.channel || "mfs"}`, ref: cleanTrx, amountCents: Number(invoice.total_cents)
      }, { client });
    })
  );
  if (!result.alreadyPaid) invalidateTenantCache();
  return result;
}

async function listInvoices(tenantId, deps = {}) {
  const res = await tenantContext.runUnscoped(() =>
    (deps.db || db).query(
      "SELECT * FROM tenant_invoices WHERE tenant_id = $1 ORDER BY id DESC LIMIT 50",
      [tenantId]
    )
  );
  return res.rows || [];
}

async function getBillingOverview(deps = {}) {
  const query = (deps.db || db).query.bind(deps.db || db);
  return tenantContext.runUnscoped(async () => {
    const [mrr, trials, paid, total, queue, overdue] = await Promise.all([
      query(`SELECT COALESCE(SUM(monthly_fee),0) AS mrr, COUNT(*)::int AS active_tenants
               FROM tenants WHERE is_root = FALSE AND status IN ('active','trial')`),
      query("SELECT COUNT(*)::int AS cnt FROM tenants WHERE is_root = FALSE AND status = 'trial'"),
      query("SELECT COUNT(DISTINCT tenant_id)::int AS cnt FROM tenant_invoices WHERE status = 'paid'"),
      query("SELECT COUNT(*)::int AS cnt FROM tenants WHERE is_root = FALSE"),
      query(`SELECT id, name, slug, status, plan_name, monthly_fee, expires_at
               FROM tenants WHERE is_root = FALSE AND status IN ('active','trial','suspended')
                AND expires_at <= NOW() + INTERVAL '7 days' ORDER BY expires_at ASC LIMIT 50`),
      query(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM(total_cents),0) AS cents
               FROM tenant_invoices WHERE status = 'pending' AND due_at < NOW() - INTERVAL '3 days'`)
    ]);
    const totalTenants = total.rows?.[0]?.cnt || 0;
    const paidTenants = paid.rows?.[0]?.cnt || 0;
    return {
      mrr: Number(mrr.rows?.[0]?.mrr || 0),
      activeTenants: mrr.rows?.[0]?.active_tenants || 0,
      trialTenants: trials.rows?.[0]?.cnt || 0,
      totalTenants,
      paidTenants,
      trialConversionPct: totalTenants ? Math.round((paidTenants / totalTenants) * 100) : 0,
      dunningQueue: queue.rows || [],
      overdueInvoices: overdue.rows?.[0]?.cnt || 0,
      overdueCents: Number(overdue.rows?.[0]?.cents || 0)
    };
  });
}

function dhakaDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(now);
}

// Nightly metering: one aggregate row per tenant per Dhaka day, idempotent.
async function snapshotUsage(deps = {}) {
  const query = (deps.db || db).query.bind(deps.db || db);
  const date = deps.date || dhakaDate(deps.now || new Date());
  const res = await tenantContext.runUnscoped(() => query(
    `INSERT INTO tenant_usage_snapshots
       (tenant_id, snapshot_date, active_subscribers, total_customers, routers, plan_id, monthly_fee_cents)
     SELECT t.id, $1::date,
            COALESCE(c.active_cnt, 0), COALESCE(c.total_cnt, 0), COALESCE(r.cnt, 0),
            t.plan_id, ROUND(t.monthly_fee * 100)::bigint
       FROM tenants t
       LEFT JOIN (SELECT tenant_id,
                         COUNT(*) FILTER (WHERE status = 'active') AS active_cnt,
                         COUNT(*) AS total_cnt
                    FROM customers GROUP BY tenant_id) c ON c.tenant_id = t.id
       LEFT JOIN (SELECT tenant_id, COUNT(*) AS cnt FROM router_devices GROUP BY tenant_id) r
              ON r.tenant_id = t.id
      WHERE t.is_root = FALSE
     ON CONFLICT (tenant_id, snapshot_date) DO UPDATE SET
       active_subscribers = EXCLUDED.active_subscribers,
       total_customers = EXCLUDED.total_customers,
       routers = EXCLUDED.routers,
       plan_id = EXCLUDED.plan_id,
       monthly_fee_cents = EXCLUDED.monthly_fee_cents
     RETURNING tenant_id`,
    [date]
  ));
  return { date, tenants: (res.rows || []).length };
}

function generateTranId() {
  return `SAAS-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

module.exports = {
  quotePlanChange,
  dunningStage,
  createInvoice,
  markInvoicePaid,
  claimMfsPayment,
  listInvoices,
  getBillingOverview,
  snapshotUsage,
  dhakaDate,
  recordEvent,
  generateTranId,
  cents,
  taka
};

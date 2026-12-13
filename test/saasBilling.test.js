"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const billing = require("../services/saasBillingService");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

test("proration: renew full price, upgrade credit for unused days, downgrade floor 0", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const tenant = { plan_id: 1, monthly_fee: 1000, expires_at: "2026-12-29T00:00:00Z" }; // 15 days left
  const renew = billing.quotePlanChange({ tenant, plan: { id: 1, name: "Basic", monthly_price: 1000, validity_days: 30 }, now });
  assert.equal(renew.kind, "renew");
  assert.equal(renew.totalCents, 100000);
  assert.equal(renew.prorationCreditCents, 0);

  const upgrade = billing.quotePlanChange({ tenant, plan: { id: 2, name: "Pro", monthly_price: 2000, validity_days: 30 }, now });
  assert.equal(upgrade.kind, "upgrade");
  assert.equal(upgrade.remainingDays, 15);
  assert.equal(upgrade.prorationCreditCents, 50000); // 1000 * 15/30
  assert.equal(upgrade.totalCents, 150000);

  const downgrade = billing.quotePlanChange({
    tenant: { plan_id: 2, monthly_fee: 2000, expires_at: "2027-01-13T00:00:00Z" },
    plan: { id: 1, name: "Basic", monthly_price: 500, validity_days: 30 }, now
  });
  assert.equal(downgrade.kind, "downgrade");
  assert.equal(downgrade.totalCents, 0); // credit capped at price

  const expired = billing.quotePlanChange({
    tenant: { plan_id: 1, monthly_fee: 1000, expires_at: "2026-12-01T00:00:00Z" },
    plan: { id: 2, name: "Pro", monthly_price: 2000, validity_days: 30 }, now
  });
  assert.equal(expired.prorationCreditCents, 0);
  assert.equal(expired.totalCents, 200000);
});

test("dunning stages T-7/T-3/T-0/+3/+7", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const at = (d) => new Date(now.getTime() + d * 86400000).toISOString();
  assert.equal(billing.dunningStage(at(7), now).stage, "warn_7");
  assert.equal(billing.dunningStage(at(3), now).stage, "warn_3");
  assert.equal(billing.dunningStage(at(0), now).stage, "expired_0");
  assert.equal(billing.dunningStage(at(-3), now).stage, "grace_3");
  assert.equal(billing.dunningStage(at(-7), now).stage, "suspend");
  assert.equal(billing.dunningStage(at(20), now), null);
});

function mockBillingDb() {
  const state = {
    tenant: { id: 2, slug: "netizen", name: "Netizen", is_root: false, status: "suspended", plan_id: 1, plan_name: "Basic", monthly_fee: 1000, max_customers: 500, max_routers: 5, expires_at: new Date(Date.now() - 86400000).toISOString(), owner_email: "o@x.com" },
    plan: { id: 2, name: "Pro", monthly_price: 2000, validity_days: 30, max_customers: 2000, max_routers: 10, is_active: true, is_custom: false },
    invoice: null, payments: [], events: [], sms: null
  };
  const client = {
    async query(sql, params = []) {
      if (sql.includes("FROM tenants WHERE id")) return { rows: [state.tenant] };
      if (sql.includes("SELECT slug FROM tenants")) return { rows: [{ slug: state.tenant.slug }] };
      if (sql.includes("FROM saas_plans")) return { rows: [state.plan] };
      if (sql.includes("UPDATE tenant_invoices SET status = 'void'")) return { rows: [] };
      if (sql.includes("INSERT INTO tenant_invoices")) {
        state.invoice = { id: 11, tenant_id: params[0], plan_id: params[1], plan_name: params[2], kind: params[3], days: params[6], subtotal_cents: params[7], proration_credit_cents: params[8], total_cents: params[9], status: "pending", snapshot_json: JSON.parse(params[10]) };
        return { rows: [state.invoice] };
      }
      if (sql.includes("SET invoice_number")) { state.invoice.invoice_number = params[1]; return { rows: [state.invoice] }; }
      if (sql.includes("INSERT INTO tenant_billing_events")) { state.events.push(params); return { rows: [{ id: state.events.length }] }; }
      if (sql.includes("FROM tenant_invoices WHERE id")) {
        return { rows: state.invoice && Number(params[0]) === state.invoice.id ? [state.invoice] : [] };
      }
      if (sql.includes("FROM mfs_sms_inbox")) return { rows: state.sms ? [state.sms] : [] };
      if (sql.includes("UPDATE mfs_sms_inbox")) {
        if (state.sms.claimed_at) return { rows: [] };
        state.sms.claimed_at = new Date(); return { rows: [{ id: state.sms.id }] };
      }
      if (sql.includes("UPDATE tenants SET")) {
        state.tenant = { ...state.tenant, plan_id: params[1], plan_name: params[2], monthly_fee: Number(params[3]), max_customers: params[4], max_routers: params[5], status: params[7] };
        return { rows: [state.tenant] };
      }
      if (sql.includes("UPDATE tenant_invoices SET status = 'paid'")) {
        state.invoice = { ...state.invoice, status: "paid", payment_method: params[1], payment_ref: params[2] };
        return { rows: [state.invoice] };
      }
      if (sql.includes("INSERT INTO tenant_subscription_payments")) { state.payments.push(params); return { rows: [{}] }; }
      return { rows: [] };
    }
  };
  return { state, db: { query: client.query, withTransaction: async (fn) => fn(client) } };
}

test("invoice create + idempotent markPaid reactivates suspended tenant once", async () => {
  const { state, db } = mockBillingDb();
  const { invoice, quote } = await billing.createInvoice(2, 2, { db });
  assert.equal(quote.kind, "upgrade");
  assert.match(invoice.invoice_number, /^SAAS-\d{6}-000011$/);
  const paid = await billing.markInvoicePaid(invoice.id, { method: "pgw_bkash_tokenized", ref: "TRX1", amountCents: quote.totalCents }, { db });
  assert.equal(paid.alreadyPaid, false);
  assert.equal(state.tenant.status, "active");
  assert.equal(state.tenant.plan_name, "Pro");
  assert.equal(state.tenant.max_customers, 2000);
  assert.equal(state.payments.length, 1);
  const again = await billing.markInvoicePaid(invoice.id, { method: "pgw_bkash_tokenized", ref: "TRX1", amountCents: quote.totalCents }, { db });
  assert.equal(again.alreadyPaid, true);
  assert.equal(state.payments.length, 1); // no double renew
});

test("markPaid rejects amount mismatch", async () => {
  const { db } = mockBillingDb();
  const { invoice } = await billing.createInvoice(2, 2, { db });
  await assert.rejects(
    () => billing.markInvoicePaid(invoice.id, { method: "pgw_x", ref: "T", amountCents: 1 }, { db }),
    /does not match/
  );
});

test("MFS claim strict: reference slug + exact amount + unclaimed", async () => {
  const { state, db } = mockBillingDb();
  const { invoice, quote } = await billing.createInvoice(2, 2, { db });
  state.sms = { id: 5, tenant_id: 1, trx_id: "ABC123", channel: "bkash", amount: quote.totalCents / 100, reference_user: "wrongslug", claimed_at: null };
  await assert.rejects(() => billing.claimMfsPayment(2, invoice.id, "abc123", { db }), /Reference must be/);
  state.sms.reference_user = "netizen";
  state.sms.amount = 1;
  await assert.rejects(() => billing.claimMfsPayment(2, invoice.id, "ABC123", { db }), /does not match/);
  state.sms.amount = quote.totalCents / 100;
  const ok = await billing.claimMfsPayment(2, invoice.id, "ABC123", { db });
  assert.equal(ok.invoice.status, "paid");
  assert.ok(state.sms.claimed_at);
  const again = await billing.claimMfsPayment(2, invoice.id, "ABC123", { db });
  assert.equal(again.alreadyPaid, true);
});

test("metering snapshot is one aggregate upsert per Dhaka day", async () => {
  let sqlSeen = "";
  const db = { query: async (sql) => { sqlSeen = sql; return { rows: [{ tenant_id: 2 }, { tenant_id: 3 }] }; } };
  const r = await billing.snapshotUsage({ db, now: new Date("2026-12-13T20:00:00Z") });
  assert.equal(r.date, "2026-12-14"); // Dhaka is UTC+6
  assert.equal(r.tenants, 2);
  assert.match(sqlSeen, /INSERT INTO tenant_usage_snapshots/);
  assert.match(sqlSeen, /ON CONFLICT \(tenant_id, snapshot_date\)/);
  assert.match(sqlSeen, /status = 'active'/);
});

test("dunning cron sends each stage once and suspends at +7 only", async () => {
  const { runTenantExpiration } = require("../jobs/tenantExpirationCron");
  const now = new Date();
  const tenants = [
    { id: 8, name: "Warn", slug: "warn", owner_email: "w@x.com", owner_phone: "01700000000", plan_name: "Basic", status: "active", expires_at: new Date(now.getTime() + 6 * 86400000).toISOString() },
    { id: 9, name: "Grace", slug: "grace", owner_email: "g@x.com", plan_name: "Basic", status: "active", expires_at: new Date(now.getTime() - 3 * 86400000).toISOString() },
    { id: 10, name: "Late", slug: "late", owner_email: "l@x.com", plan_name: "Basic", status: "active", expires_at: new Date(now.getTime() - 8 * 86400000).toISOString() }
  ];
  const seen = new Set();
  const suspendedIds = [];
  const emails = [];
  const whatsapps = [];
  const query = async (sql, params = []) => {
    if (sql.includes("INSERT INTO tenant_billing_events")) {
      const key = params.slice(0, 5).join("|");
      if (seen.has(key)) return { rows: [] };
      seen.add(key);
      return { rows: [{ id: seen.size }] };
    }
    if (sql.includes("FROM tenants t")) return { rows: tenants };
    if (sql.includes("SET status = 'suspended'")) { suspendedIds.push(params[0]); return { rows: [{ id: params[0] }] }; }
    return { rows: [] };
  };
  const opts = {
    skipLock: true, query, now,
    emailSvc: { sendEmail: async (m) => { emails.push(m); } },
    whatsappSend: async (m) => { whatsapps.push(m); }
  };
  const first = await runTenantExpiration(opts);
  assert.equal(first.warned, 3);
  assert.equal(first.suspended, 1);
  assert.deepEqual(suspendedIds, [10]); // grace tenant NOT suspended
  assert.equal(whatsapps.length, 1); // only tenant with phone
  const second = await runTenantExpiration(opts);
  assert.equal(second.warned, 0); // stage dedupe
  assert.equal(emails.length, 3);
});

test("wiring: schema/init/routes/pgw/resolver/vat-return/i18n", () => {
  const schema = read("db/schema.sql");
  for (const tbl of ["tenant_usage_snapshots", "tenant_invoices", "tenant_billing_events"]) {
    assert.ok(schema.includes(`CREATE TABLE IF NOT EXISTS ${tbl}`), tbl);
  }
  assert.ok(read("db/init.js").includes("syncSaasBillingTables"));
  const routes = read("routes/saasTenantRoutes.js");
  for (const r of ["/billing/me", "/billing/checkout", "/billing/claim-mfs", "/billing/overview"]) {
    assert.ok(routes.includes(r), r);
  }
  assert.ok(read("controllers/pgwController.js").includes('locked.purpose === "saas_renewal"'));
  assert.ok(read("controllers/pgwController.js").includes("/admin/billing-plan"));
  const resolver = read("middleware/tenantResolver.js");
  assert.ok(resolver.includes("isSaasBillingPath"));
  const server = read("server.js");
  assert.ok(server.includes('"/admin/reports/vat-return"'), "vat-return view route registered");
  assert.ok(server.includes('"/admin/billing-plan"'));
  assert.ok(server.includes("startTenantUsageMetering"));
  const reports = read("views/reports.ejs");
  assert.ok(reports.includes('data-report="vat-return"'));
  assert.ok(reports.includes("kind==='vat-return'"));
  assert.ok(read("views/admin.ejs").includes('href="/admin/billing-plan"'));
  // Root tables must NOT be tenantSqlScope-registered (subject-tenant semantics)
  const scope = read("services/tenantSqlScope.js");
  assert.ok(!scope.includes('"tenant_invoices"'));
  assert.ok(!scope.includes('"tenant_billing_events"'));
  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  assert.ok(en.billing_plan && bn.billing_plan);
});

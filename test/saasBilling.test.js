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
  assert.ok(!reports.includes('nav nav-pills'));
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
  assert.ok(en.subscription_overview && bn.subscription_overview);
});

test("BP-09: GET /api/saas/billing/me denies non-super_admin on root tenant 1 and allows super_admin", async () => {
  const saasBillingController = require("../controllers/saasBillingController");
  const billing = require("../services/saasBillingService");
  const saasTenantService = require("../services/saasTenantService");
  const appSettings = require("../services/appSettings");
  const db = require("../db");

  const origOverview = billing.getBillingOverview;
  const origStatus = saasTenantService.getTenantWorkspaceStatus;
  const origSettings = appSettings.getAllSettings;
  const origQuery = db.query;

  billing.getBillingOverview = async () => ({ mrr: 5000, activeTenants: 4, trialTenants: 0, trialConversionPct: 100, overdueInvoices: 0, overdueCents: 0, dunningQueue: [] });
  saasTenantService.getTenantWorkspaceStatus = async () => ({ planName: "Root", quotas: { customers: {}, routers: {} } });
  appSettings.getAllSettings = async () => ({});
  db.query = async () => ({ rows: [{ slug: "root" }] });

  try {
    const mkRes = () => ({
      statusCode: 200,
      headers: {},
      body: null,
      set(k, v) { this.headers[k] = v; return this; },
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; }
    });

    const staffRes = mkRes();
    await saasBillingController.billingMe({ tenantId: 1, session: { role: "staff" } }, staffRes);
    assert.equal(staffRes.statusCode, 403);
    assert.equal(staffRes.body.code, "ROOT_SUPER_ADMIN_ONLY");
    assert.equal(staffRes.body.overview, undefined);

    const adminRes = mkRes();
    await saasBillingController.billingMe({ tenantId: 1, session: { role: "super_admin" } }, adminRes);
    assert.equal(adminRes.statusCode, 200);
    assert.equal(adminRes.body.success, true);
    assert.equal(adminRes.body.overview.mrr, 5000);
  } finally {
    billing.getBillingOverview = origOverview;
    saasTenantService.getTenantWorkspaceStatus = origStatus;
    appSettings.getAllSettings = origSettings;
    db.query = origQuery;
  }
});

test("BP-01: Root sidebar shows Subscription Overview under SaaS and hides Billing & Plan under Settings; Tenant Admin keeps Billing & Plan", async () => {
  const ejs = require("ejs");
  const path = require("node:path");
  const renderSidebar = (file, locals) => ejs.renderFile(path.join(__dirname, "..", file), { portalBaseUrl: "https://isp.faznetwork.com", ...locals });

  for (const file of ["views/admin.ejs", "views/partials/admin-shell-open.ejs"]) {
    const rootHtml = await renderSidebar(file, {
      isRootTenant: true,
      currentRole: "super_admin",
      brandSettings: { company_name: "Test ISP" },
      title: "Admin"
    });
    const settingsBlockRoot = rootHtml.slice(rootHtml.indexOf('id="general-settings-submenu"'), rootHtml.indexOf("</ul>", rootHtml.indexOf('id="general-settings-submenu"')));
    assert.ok(!settingsBlockRoot.includes('href="/admin/billing-plan"'), `${file} Root Settings must not show Billing & Plan`);
    assert.ok(rootHtml.includes('data-key="subscription_overview">Subscription Overview</span>'), `${file} Root SaaS nav must show Subscription Overview`);

    const tenantHtml = await renderSidebar(file, {
      isRootTenant: false,
      currentRole: "tenant_admin",
      brandSettings: { company_name: "Tenant ISP" },
      title: "Admin"
    });
    const settingsBlockTenant = tenantHtml.slice(tenantHtml.indexOf('id="general-settings-submenu"'), tenantHtml.indexOf("</ul>", tenantHtml.indexOf('id="general-settings-submenu"')));
    assert.ok(settingsBlockTenant.includes('href="/admin/billing-plan"'), `${file} Tenant Admin Settings must keep Billing & Plan`);
    assert.ok(!tenantHtml.includes('data-key="subscription_overview"'), `${file} Tenant Admin must not see Root Subscription Overview`);
  }
});

test("BP-02/BP-03/BP-04/BP-05: saas-billing.js preserves selected planId on MFS fallback, skips checkout when PGW disabled, shows amount, and hides TrxID form without MFS numbers", () => {
  const src = read("public/js/saas-billing.js");
  assert.ok(src.includes("if (!d.checkout.pgwEnabled) {\n        await openMfsForPlan(chosenPlanId);") || src.includes("if (!d.checkout.pgwEnabled)"), "BP-02: skips checkout when PGW disabled");
  assert.ok(src.includes("mfsPlanId = Number(planId) || null;"), "BP-03: openMfsForPlan assigns chosen planId to mfsPlanId");
  assert.ok(src.includes("openMfsForPlan(chosenPlanId, e.data?.invoice)"), "BP-03: ROOT_PGW_DISABLED fallback preserves chosenPlanId");
  assert.ok(src.includes('id="mfsAmountBox"') && src.includes("/api/saas/billing/invoice"), "BP-04: calculates and displays payable amount in MFS card");
  assert.ok(src.includes("const hasMfs = Boolean(mfsList);") && src.includes('id="mfsUnavailableMsg"'), "BP-05: hides MFS claim UI when no MFS number is configured");
});

test("RA-01: invoicePdf enforces tenant ownership and restricts cross-tenant access to Root super_admin", async () => {
  const saasBillingController = require("../controllers/saasBillingController");
  const db = require("../db");
  const origQuery = db.query;

  db.query = async (sql) => {
    if (sql.includes("FROM tenant_invoices i")) {
      return {
        rows: [{
          id: 55,
          tenant_id: 3,
          tenant_name: "Tenant Three",
          tenant_slug: "t3",
          status: "pending",
          subtotal_cents: 50000,
          proration_credit_cents: 0,
          total_cents: 50000,
          paid_cents: 0
        }]
      };
    }
    return { rows: [] };
  };

  const mkRes = () => ({
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; }
  });

  try {
    const rootStaffRes = mkRes();
    await saasBillingController.invoicePdf({ tenantId: 1, session: { role: "staff" }, params: { id: "55" } }, rootStaffRes);
    assert.equal(rootStaffRes.statusCode, 403);
    assert.equal(rootStaffRes.body.code, "FORBIDDEN_INVOICE_ACCESS");

    const otherTenantRes = mkRes();
    await saasBillingController.invoicePdf({ tenantId: 2, session: { role: "tenant_admin" }, params: { id: "55" } }, otherTenantRes);
    assert.equal(otherTenantRes.statusCode, 403);
    assert.equal(otherTenantRes.body.code, "FORBIDDEN_INVOICE_ACCESS");
  } finally {
    db.query = origQuery;
  }
});

test("RA-02 & PLAN_CAPACITY_EXCEEDED: rejects omitted/zero/trial plans, zero-total without credit, and undersized capacity; allows valid proration credit", async () => {
  const { state, db } = mockBillingDb();

  await assert.rejects(
    () => billing.createInvoice(2, null, { db }),
    (e) => e.statusCode === 400 && e.code === "PLAN_UNAVAILABLE"
  );

  state.plan = { id: 4, name: "Zero Plan", monthly_price: 0, validity_days: 30, max_customers: 100, max_routers: 3, is_active: true, is_trial: false, is_custom: false };
  await assert.rejects(
    () => billing.createInvoice(2, 4, { db }),
    (e) => e.statusCode === 400 && e.code === "PLAN_UNAVAILABLE"
  );

  // Valid proration credit covering full upgrade price still settles cleanly
  state.plan = { id: 2, name: "Pro", monthly_price: 2000, validity_days: 30, max_customers: 2000, max_routers: 10, is_active: true, is_trial: false, is_custom: false };
  state.tenant.monthly_fee = 3000;
  state.tenant.expires_at = new Date(Date.now() + 25 * 86400000).toISOString();
  const credited = await billing.createInvoice(2, 2, { db });
  assert.equal(credited.quote.totalCents, 0);
  const settled = await billing.markInvoicePaid(credited.invoice.id, { method: "proration_credit", ref: "credit:11", amountCents: 0 }, { db });
  assert.equal(settled.invoice.status, "paid");

  // Tampered zero-total invoice without credit fails closed inside markInvoicePaid
  state.invoice = { id: 12, tenant_id: 2, plan_id: 2, plan_name: "Pro", kind: "renew", days: 30, subtotal_cents: 0, proration_credit_cents: 0, total_cents: 0, status: "pending" };
  await assert.rejects(
    () => billing.markInvoicePaid(12, { method: "proration_credit", ref: "tamper", amountCents: 0 }, { db }),
    (e) => e.statusCode === 400 && e.code === "PLAN_UNAVAILABLE"
  );

  // Capacity guard: 150 customers cannot buy 1-100 tier
  const capDb = {
    async query(sql) {
      if (sql.includes("FROM tenants WHERE id")) return { rows: [{ id: 2, is_root: false, monthly_fee: 500 }] };
      if (sql.includes("FROM saas_plans WHERE id")) return { rows: [{ id: 10, name: "1–100 Customers", monthly_price: 500, validity_days: 30, max_customers: 100, max_routers: 3, is_active: true, is_trial: false, is_custom: false }] };
      if (sql.includes("FROM customers WHERE tenant_id")) return { rows: [{ cnt: 150 }] };
      if (sql.includes("FROM router_devices WHERE tenant_id")) return { rows: [{ cnt: 1 }] };
      return { rows: [] };
    },
    async withTransaction(fn) { return fn({ query: this.query.bind(this) }); }
  };
  await assert.rejects(
    () => billing.createInvoice(2, 10, { db: capDb }),
    (e) => e.statusCode === 400 && e.code === "PLAN_CAPACITY_EXCEEDED"
  );
});

test("RA-03 & RA-09: saas-billing.js binds mfsInvoiceId and rejects non-JSON HTTP 200 responses", () => {
  const billingJs = read("public/js/saas-billing.js");
  assert.ok(billingJs.includes("body: JSON.stringify({ invoiceId: mfsInvoiceId, planId: mfsPlanId"), "RA-03: claim-mfs sends bound mfsInvoiceId");
  assert.ok(billingJs.includes('if (!ct.includes("application/json"))'), "RA-09: saas-billing.js rejects non-JSON responses");
  assert.ok(billingJs.includes("Too small for your current usage") && billingJs.includes("Recommended"), "capacity UI disables undersized plans and marks Recommended");

  const earlyJs = read("public/js/admin-app-early.js");
  assert.ok(earlyJs.includes("Unexpected non-JSON response"), "RA-09: admin-app-early.js rejects non-JSON HTTP 200 responses");
});

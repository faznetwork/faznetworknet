'use strict';

const db = require('../db');
const customerController = require('./customerController');
const tenantContext = require('../services/tenantContext');
const { ensureBillingAccount } = require('../services/resellerBillingAccountService');
const resellerFinanceService = require('../services/resellerFinanceService');

function resellerPopIds(req) {
  const ids = req.tenantScope?.popIds;
  if (!Array.isArray(ids)) {
    throw Object.assign(new Error('Verified reseller POP scope is required.'), { statusCode: 403 });
  }
  return ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
}

function customerKey(value) {
  return String(value ?? '').trim().slice(0, 100);
}

function handleError(res, error, operation) {
  console.error('[Reseller Portal] ' + operation + ' failed:', error);
  return res.status(error.statusCode || 503).json({
    success: false,
    ...(error.statusCode && error.code ? { code: error.code } : {}),
    message: error.statusCode ? error.message : 'Reseller portal data is temporarily unavailable.'
  });
}

async function overview(req, res) {
  try {
    const popIds = resellerPopIds(req);
    const resellerId = Number(req.auth?.resellerId);
    if (!Number.isSafeInteger(resellerId) || resellerId < 1) throw Object.assign(new Error('Verified reseller identity is required.'), { statusCode: 403 });
    const billingAccount = await ensureBillingAccount(resellerId);
    const popResult = await db.query(
      `SELECT p.id, p.name, p.area_zone, p.status, p.vlan_id, p.pppoe_enabled, p.pppoe_ip_pool,
              to_jsonb(p)->>'pppoe_server' AS pppoe_server,
              to_jsonb(p)->>'pppoe_interface' AS pppoe_interface,
              COALESCE(NULLIF(hb.data->>'status','')='active',(hb.data->>'is_active')::boolean,FALSE) AS hotspot_enabled
       FROM pops p
       LEFT JOIN LATERAL (SELECT to_jsonb(hb) AS data FROM public.pop_hotspot_bindings hb WHERE hb.pop_id = p.id LIMIT 1) hb ON true
       WHERE p.reseller_id=$1 ORDER BY p.name ASC, p.id ASC`,
      [resellerId]
    );

    const customerResult = await db.query(
      `SELECT
         COUNT(*) FILTER (
           WHERE status='active'
             AND (expiration_date >= CURRENT_DATE OR expiration_date IS NULL)
         )::int AS active_customer_count,
         COUNT(*) FILTER (
           WHERE status <> 'active'
              OR (expiration_date IS NOT NULL AND expiration_date < CURRENT_DATE)
         )::int AS inactive_expired_customer_count
       FROM customers
       WHERE pop_id = ANY($1::bigint[])`,
      [popIds]
    );

    const paymentResult = await db.query(
      `SELECT COUNT(t.id)::int AS renewal_count,
              COALESCE(SUM(t.amount), 0)::numeric(14,2) AS collection_amount
       FROM transactions t
       INNER JOIN customers c
         ON LOWER(c.username) = LOWER(t.matched_username)
       WHERE c.pop_id = ANY($1::bigint[])
         AND t.matched_username IS NOT NULL
         AND LOWER(t.matched_username) = LOWER(c.username)
         AND t.service_type = 'pppoe'
         AND t.status = 'PAID'
         AND t.created_at >= (
           date_trunc('month', NOW() AT TIME ZONE 'Asia/Dhaka')
           AT TIME ZONE 'Asia/Dhaka'
         )
         AND t.created_at < (
           (date_trunc('month', NOW() AT TIME ZONE 'Asia/Dhaka') + INTERVAL '1 month')
           AT TIME ZONE 'Asia/Dhaka'
         )`,
      [popIds]
    );

    const customers = customerResult.rows[0] || {};
    const payments = paymentResult.rows[0] || {};
    return res.json({
      success: true,
      metrics: {
        assignedPopCount: popResult.rows.length,
        activeCustomerCount: Number(customers.active_customer_count || 0),
        inactiveExpiredCustomerCount: Number(customers.inactive_expired_customer_count || 0),
        monthlyRenewalCount: Number(payments.renewal_count || 0),
        monthlyCollectionAmount: String(payments.collection_amount || '0.00')
      },
      pops: popResult.rows,
      billingAccount, walletBalance: billingAccount.wallet_balance,
      creditLimit: billingAccount.credit_limit, receivableBalance: billingAccount.receivable_balance,
      availableCredit: billingAccount.availableCredit
    });
  } catch (error) {
    return handleError(res, error, 'Overview');
  }
}

async function renderDashboard(req, res) {
  try {
    const resellerId = Number(req.auth?.resellerId);
    if (!Number.isSafeInteger(resellerId) || resellerId < 1) throw Object.assign(new Error('Verified reseller identity is required.'), { statusCode: 403 });
    const billingAccount = req.billingAccount || null;
    res.set('Cache-Control','no-store, no-cache, must-revalidate, private');
    return res.render('reseller-dashboard',{title:'Network Overview · Reseller Workspace',
      resellerName:req.session.auth?.name||req.session.resellerName||'Reseller',
      activePath:req.path,currentPath:req.path,billingAccount,
      billingAccountUnavailable: !billingAccount});
  } catch(error) {
    console.error('[Reseller Portal] Dashboard billing snapshot failed:',error);
    return res.status(error.statusCode||503).send(error.statusCode && error.statusCode < 500 ? error.message : 'Reseller dashboard is temporarily unavailable. Please retry or contact support.');
  }
}

async function listCustomers(req, res) {
  try {
    const popIds = resellerPopIds(req);
    const result = await db.query(
      `SELECT c.id, c.full_name, c.username, c.phone, c.photo_url,
              c.phone_verified_at, c.package_name,
              c.status, c.expiration_date, c.monthly_bill, c.pop_id,
              c.billing_status, CASE WHEN p.reseller_id IS NULL AND p.name='FAZ Main (Direct)' THEN 'Direct' ELSE p.name END AS pop_name
       FROM customers c
       INNER JOIN pops p ON p.id = c.pop_id
       WHERE c.pop_id = ANY($1::bigint[])
         AND p.reseller_id = $2
         AND p.tenant_id = $3
       ORDER BY c.full_name ASC, c.id ASC`,
      [popIds, Number(req.auth.resellerId), tenantContext.getCurrentTenantId()]
    );
    return res.json({ success: true, customers: result.rows });
  } catch (error) {
    return handleError(res, error, 'Customer directory');
  }
}

const allowedPackagesService = require('../services/resellerAllowedPackagesService');

async function packages(req, res) {
  try {
    // Read-only catalog: do not open MikroTik connections while rendering the form.
    const resellerId = Number(req.auth?.resellerId);
    const tid = tenantContext.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? tenantContext.getTenantContext()?.tenantId ?? tenantContext.getCurrentTenantId());
    const result = await db.query(`SELECT id, plan_name AS name,
      COALESCE(profile_name, plan_name) AS profile_name, price, duration_months
      FROM packages
      WHERE LOWER(COALESCE(profile_name, plan_name, '')) NOT LIKE '%default%'
        AND LOWER(COALESCE(profile_name, plan_name, '')) <> 'vpn'
        AND LOWER(COALESCE(profile_name, plan_name, '')) NOT LIKE 'template%'
        AND LOWER(COALESCE(profile_name, plan_name, '')) NOT LIKE 'internal%'
        AND LOWER(COALESCE(profile_name, plan_name, '')) NOT LIKE 'system%'
      ORDER BY plan_name ASC, id ASC`);
    const rows = result.rows || [];
    const allowedInfo = resellerId && tid
      ? await allowedPackagesService.getResellerAllowedPackages(db.query.bind(db), { tenantId: tid, resellerId }).catch(() => null)
      : null;
    const allowedMap = allowedInfo && Array.isArray(allowedInfo.pppoe)
      ? new Map(allowedInfo.pppoe.map(item => [String(item.id), item]))
      : null;

    const list = [];
    for (const row of rows) {
      const rule = allowedMap ? allowedMap.get(String(row.id)) : null;
      if (allowedInfo && allowedInfo.hasCustomPppoe && (!rule || rule.is_enabled !== true)) continue;
      const retail = Number(row.price || 0);
      const wholesale = rule ? Number(rule.effective_wholesale_price ?? retail) : retail;
      list.push({
        id: String(row.id),
        name: row.name,
        profileName: row.profile_name,
        price: retail,
        wholesalePrice: wholesale,
        durationMonths: Number(row.duration_months || 1)
      });
    }
    return res.json({ success: true, packages: list });
  } catch (error) { return handleError(res, error, 'Package catalog'); }
}
async function createCustomer(req, res) {
  const resellerId = Number(req.auth?.resellerId);
  const scopedResellerId = Number(req.tenantScope?.resellerId);
  const popIds = resellerPopIds(req);
  const requestedPopId = Number(req.body?.pop_id);

  if (!Number.isSafeInteger(resellerId) || resellerId < 1 || resellerId !== scopedResellerId) {
    return res.status(403).json({ success: false, message: 'Verified reseller identity and tenant scope do not match.' });
  }
  if (!Number.isSafeInteger(requestedPopId) || requestedPopId < 1) {
    return res.status(400).json({ success: false, message: 'Select one of your assigned active POPs before creating a customer.' });
  }
  if (!popIds.includes(requestedPopId)) {
    return res.status(403).json({ success: false, message: 'The selected POP is not assigned to your reseller account.' });
  }

  // POP ownership is checked again under a database row lock by the existing
  // customer creation transaction. Never accept tenant/network ownership fields
  // from the browser; VLAN and MikroTik IP Pool remain POP-owned configuration.
  const body = { ...(req.body || {}), pop_id: requestedPopId };
  delete body.reseller_id;
  delete body.vlan_id;
  delete body.mikrotik_ip_pool;
  delete body.pppoe_ip_pool;
  delete body.pppoe_enabled;
  delete body.pppoe_server;
  delete body.pppoe_interface;
  delete body.routerId;
  req.body = body;
  return customerController.createCustomer(req, res);
}

async function getCustomer(req, res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  const key = customerKey(req.params.id);
  if (!key) return res.status(400).json({ success: false, message: 'Customer identifier is required.' });

  try {
    const popIds = resellerPopIds(req);
    const scoped = await db.query(
      `SELECT c.id, c.full_name, c.username, c.password AS pppoe_password, c.phone, c.email,
              c.photo_url, c.phone_verified_at, c.area_zone,
              c.package_name, c.profile, c.status, c.expiration_date,
              c.monthly_bill, c.connection_date, c.installation_address,
              c.pop_id, CASE WHEN p.reseller_id IS NULL AND p.name='FAZ Main (Direct)' THEN 'Direct' ELSE p.name END AS pop_name, p.area_zone AS pop_area_zone
       FROM customers c
       INNER JOIN pops p ON p.id = c.pop_id
       WHERE (c.id::text = $1 OR LOWER(c.username) = LOWER($1))
         AND c.pop_id = ANY($2::bigint[])
         AND p.reseller_id = $3
       LIMIT 1`,
      [key, popIds, Number(req.auth.resellerId)]
    );

    if (!scoped.rows.length) {
      return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    return res.json({ success: true, customer: scoped.rows[0] });
  } catch (error) {
    return handleError(res, error, 'Customer profile');
  }
}

async function renewCustomer(req, res) {
  const customerId = String(req.params.id || '').trim();
  const resellerId = Number(req.auth?.resellerId);
  const idempotencyKey = req.get?.('Idempotency-Key') || req.headers?.['idempotency-key'];
  if (!/^[1-9]\d{0,18}$/.test(customerId)) return res.status(400).json({ success:false, message:'A valid customer ID is required.' });
  if (!idempotencyKey) return res.status(400).json({ success:false, code:'INVALID_IDEMPOTENCY_KEY', message:'A renewal request key is required. Please retry from the customer directory.' });
  try {
    const outcome = await db.withTransaction(async client => {
      const result = await client.query(
        `SELECT c.id,c.tenant_id,c.full_name,c.username,c.password,c.phone,c.package_name,c.profile,c.monthly_bill,
                c.expiration_date,c.billing_cycle,c.billing_duration_days,c.router_id,c.status,
                c.provisioning_status,c.pop_id,p.router_id AS pop_router_id,
                COALESCE(pkg.price,c.monthly_bill) AS charge,
                COALESCE(pkg.profile_name,pkg.plan_name,c.profile) AS router_profile,
                pu.caller_id
         FROM customers c
         INNER JOIN pops p ON p.id=c.pop_id AND p.reseller_id=$2
         LEFT JOIN packages pkg ON LOWER(pkg.plan_name)=LOWER(c.package_name)
                              OR LOWER(pkg.profile_name)=LOWER(c.profile)
         LEFT JOIN pppoe_users pu ON LOWER(pu.username)=LOWER(c.username)
         WHERE c.id=$1 AND c.pop_id=ANY($3::bigint[])
         ORDER BY pkg.id ASC LIMIT 1 FOR UPDATE OF c`,
        [customerId, resellerId, resellerPopIds(req)]
      );
      const customer = result.rows[0];
      if (!customer) return { kind:'not_found' };
      const existing = await resellerFinanceService.findCustomerCharge(client, resellerId, customer.id, idempotencyKey);
      if (existing) {
        const dateMatch = String(existing.existing.description || '').match(/through (\d{4}-\d{2}-\d{2})$/);
        if (!dateMatch) throw Object.assign(new Error('The previous renewal charge is missing its expiration record.'), { statusCode:409, code:'RENEWAL_REPLAY_INCOMPLETE' });
        return { kind:'renewal', customer, expirationDate:dateMatch[1], billing:{ replayed:true, ledgerEntryId:String(existing.existing.id), billingMode:existing.existing.account_type==='wallet'?'prepaid':'postpaid' } };
      }
      const retailPrice = Number(customer.charge || 0);
      if (!Number.isFinite(retailPrice) || retailPrice <= 0) throw Object.assign(new Error('This customer has no positive package price configured.'), { statusCode:409, code:'ZERO_PACKAGE_PRICE' });
      const pricingTenantId = tenantContext.parseValidTenantId(customer.tenant_id ?? req.tenantId ?? tenantContext.getTenantContext()?.tenantId ?? tenantContext.getCurrentTenantId());
      const pricing = await allowedPackagesService.resolveResellerPppoePackagePricing(client.query.bind(client), {
        tenantId: pricingTenantId,
        resellerId,
        popId: customer.pop_id,
        packageDef: { name: customer.package_name, profileName: customer.router_profile || customer.profile, price: retailPrice }
      });
      if (!pricing.allowed) {
        throw Object.assign(new Error(pricing.message), { statusCode: 403, code: pricing.code || 'PACKAGE_NOT_ALLOWED_FOR_RESELLER' });
      }
      const price = Number(pricing.wholesalePrice);
      if (!Number.isFinite(price) || price <= 0) throw Object.assign(new Error('This customer has no positive chargeable wholesale price configured.'), { statusCode:409, code:'ZERO_PACKAGE_PRICE' });
      const expirationDate = customerController.nextBillingExpiryDate(customer.expiration_date, customer.billing_cycle, customer.billing_duration_days);
      const billingInput = {
        resellerId, customerId:customer.id, amount:String(price.toFixed(2)), idempotencyKey,
        description:'Manual renewal for customer ' + customer.username + ' through ' + expirationDate,
        actorUserId:resellerId
      };
      const prepared = await resellerFinanceService.prepareCustomerCharge(client, billingInput);
      const billing = await resellerFinanceService.postCustomerCharge(client, billingInput, prepared);
      billing.amount = price;
      // Record the renewal in the shared payment history so Customer 360's
      // Record of Payment shows it like any other cash renewal. The trx_id
      // derives from the idempotency key, so a replayed request can never
      // create a second row.
      if (!pricingTenantId) {
        throw Object.assign(new Error('Valid tenant context is required for renewal.'), { statusCode: 400, code: 'TENANT_CONTEXT_REQUIRED' });
      }
      await client.query(
        "INSERT INTO transactions(tenant_id,channel,trx_id,amount,status,matched_username,sender_phone,used,service_type) VALUES($1,'cash',$2,$3,'PAID',$4,$5,TRUE,'pppoe') ON CONFLICT (trx_id) DO NOTHING",
        [pricingTenantId, 'CASH-RESELLER-' + idempotencyKey, price, customer.username, customer.phone]
      );
      await client.query(
        `UPDATE customers SET expiration_date=$1::date,paid_until=$1::date,billing_status='paid',
           last_paid_at=NOW(),provisioning_status='pending',updated_at=NOW() WHERE id=$2`,
        [expirationDate, customer.id]
      );
      return { kind:'renewal', customer, expirationDate, billing };
    });
    if (outcome.kind==='not_found') return res.status(404).json({ success:false, message:'Customer was not found in your assigned POPs.' });

    const { customer, expirationDate, billing } = outcome;
    const resellerAmount = Number(billing?.amount || customer.charge || 0);
    const renewalTenantId = tenantContext.parseValidTenantId(customer.tenant_id ?? req.tenantId ?? tenantContext.getCurrentTenantId());
    const renewalBillingMode = String(billing?.billingMode || 'prepaid').toLowerCase() === 'postpaid' ? 'postpaid' : 'prepaid';
    if (renewalTenantId) {
      void require("../services/invoiceService").issueInvoiceSafe({ tenantId: renewalTenantId, customer: { ...customer, tenant_id: renewalTenantId, expiration_date: expirationDate }, amount: resellerAmount, paidAmount: resellerAmount, sourceType: "transaction", sourceId: "CASH-RESELLER-" + idempotencyKey });
      void (() => {
        const gl = require("../services/glService");
        return gl.postSafely(gl.resellerPppoeChargeEntry({
          tenantId: renewalTenantId,
          sourceId: "trx:CASH-RESELLER-" + idempotencyKey,
          amount: resellerAmount,
          billingMode: renewalBillingMode,
          memo: "Reseller renewal (" + renewalBillingMode + ")"
        }));
      })();
    }
    try {
      const router = await customerController.getCustomerRouterService({ ...customer, router_id: customer.pop_router_id ?? customer.router_id });
      const comment = customerController.buildExpirationComment(customer.full_name, customer.phone, expirationDate);
      await router.updateSecret(customer.username, {
        password:customer.password, profile:customer.router_profile || customer.profile,
        comment, disabled:false
      });
      await router.kickActiveUser(customer.username).catch(() => null);
      await db.withTransaction(async client => {
        await client.query(
          `UPDATE customers SET status='active',provisioning_status='provisioned',fup_throttled=FALSE,fup_throttled_at=NULL,fup_active_profile=NULL,fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_notice_sent_at=NULL,fup_manual_forced=FALSE,fup_cycle_bytes=0,fup_cycle_start=NULL,fup_baseline_bytes=0,fup_baseline_cycle_start=NULL,updated_at=NOW() WHERE id=$1`,
          [customer.id]
        );
        await client.query(
          `INSERT INTO pppoe_users(username,password,profile,service,disabled,comment,phone,router_id,expiry_date,status,caller_id,billing_status,last_paid_at,paid_until,synced_at,updated_at)
           VALUES($1,$2,$3,'pppoe',false,$4,$5,$6,$7,'active',$8,'paid',NOW(),$7,NOW(),NOW())
           ON CONFLICT(tenant_id, username) DO UPDATE SET password=EXCLUDED.password,profile=EXCLUDED.profile,disabled=false,
             comment=EXCLUDED.comment,phone=EXCLUDED.phone,router_id=EXCLUDED.router_id,expiry_date=EXCLUDED.expiry_date,
             status='active',caller_id=COALESCE(NULLIF(EXCLUDED.caller_id,''),pppoe_users.caller_id),billing_status='paid',
             last_paid_at=NOW(),paid_until=EXCLUDED.paid_until,synced_at=NOW(),updated_at=NOW()`,
          [customer.username,customer.password,customer.router_profile||customer.profile,comment,customer.phone,customer.router_id,expirationDate,customer.caller_id||null]
        );
      });
    } catch (routerError) {
      console.error('[Reseller Renewal] Router provisioning remains pending:', routerError.message);
      return res.status(503).json({ success:false, code:'RENEWAL_PROVISIONING_PENDING', charged:true, expirationDate, message:'Wallet charged and renewal recorded. Router provisioning is pending; retry this request to finish without charging again.' });
    }
    return res.json({ success:true, replayed:Boolean(billing.replayed), expirationDate, billing:{ billingMode:billing.billingMode, ledgerEntryId:billing.ledgerEntryId, ...(billing.account ? { walletBalance:String(billing.account.wallet_balance), receivableBalance:String(billing.account.receivable_balance) } : {}) }, message:'Customer renewed successfully.' });
  } catch (error) {
    if (error.code==='INSUFFICIENT_WALLET_BALANCE') return res.status(400).json({ success:false, code:error.code, message:error.message });
    return res.status(error.statusCode || 503).json({ success:false, code:error.code, message:error.statusCode ? error.message : 'Customer renewal is temporarily unavailable.' });
  }
}

async function liveSession(req, res) {
  // Reuse the established target-router status resolver after this router has
  // authenticated the reseller and loaded the reseller's POP tenant scope.
  return customerController.getCustomerLiveSession(req, res);
}

async function paymentHistory(req, res) {
  const key = customerKey(req.params.id);
  if (!key) return res.status(400).json({ success: false, message: 'Customer identifier is required.' });

  try {
    const popIds = resellerPopIds(req);
    const customerResult = await db.query(
      `SELECT c.id, c.username
       FROM customers c
       INNER JOIN pops p ON p.id = c.pop_id
       WHERE (c.id::text = $1 OR LOWER(c.username) = LOWER($1))
         AND c.pop_id = ANY($2::bigint[])
         AND p.reseller_id = $3
       LIMIT 1`,
      [key, popIds, Number(req.auth.resellerId)]
    );
    const customer = customerResult.rows[0];
    if (!customer) {
      return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    const result = await db.query(
      `SELECT t.id, t.trx_id, t.amount, t.channel, t.status, t.created_at
       FROM transactions t
       INNER JOIN customers c
         ON LOWER(c.username) = LOWER(t.matched_username)
       WHERE c.id = $1
         AND c.pop_id = ANY($2::bigint[])
         AND LOWER(t.matched_username) = LOWER(c.username)
         AND t.matched_username IS NOT NULL
         AND (t.status IN ('processed','PAID','processing')
              OR LOWER(t.status) IN ('processed','paid','processing'))
         AND t.service_type = 'pppoe'
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT 100`,
      [customer.id, popIds]
    );
    return res.json({ success: true, payments: result.rows });
  } catch (error) {
    return handleError(res, error, 'Customer payment history');
  }
}

async function updateCustomerPassword(req, res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  const key = customerKey(req.params.id);
  const resellerId = Number(req.auth?.resellerId);
  if (!key) {
    return res.status(400).json({ success: false, message: 'Customer identifier is required.' });
  }
  if (!Number.isSafeInteger(resellerId) || resellerId < 1) {
    return res.status(403).json({ success: false, message: 'Verified reseller identity is required.' });
  }

  const rawPassword = String(req.body?.new_password ?? req.body?.newPassword ?? req.body?.password ?? '').trim();
  if (!rawPassword || rawPassword.length < 6 || rawPassword.length > 128 || /[\u0000-\u001f\u007f]/.test(rawPassword)) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_CUSTOMER_PASSWORD',
      message: 'Customer password must be 6–128 printable characters.'
    });
  }

  try {
    const popIds = resellerPopIds(req);
    const scoped = await db.query(
      `SELECT c.id, c.username, c.full_name, c.phone, c.profile, c.status,
              c.expiration_date, c.router_id, c.pop_id
         FROM customers c
         INNER JOIN pops p ON p.id = c.pop_id
        WHERE (c.id::text = $1 OR LOWER(c.username) = LOWER($1))
          AND c.pop_id = ANY($2::bigint[])
          AND p.reseller_id = $3
        LIMIT 1`,
      [key, popIds, resellerId]
    );
    const customer = scoped.rows[0];
    if (!customer) {
      return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    await db.withTransaction(async client => {
      await client.query(
        'UPDATE customers SET password = $1, updated_at = NOW() WHERE id = $2 AND pop_id = ANY($3::bigint[])',
        [rawPassword, customer.id, popIds]
      );
      await client.query(
        'UPDATE pppoe_users SET password = $1, updated_at = NOW() WHERE LOWER(username) = LOWER($2)',
        [rawPassword, customer.username]
      );
    });

    let routerSynced = false;
    try {
      const router = await customerController.getCustomerRouterService({ ...customer, router_id: customer.pop_router_id ?? customer.router_id });
      await router.updateSecret(customer.username, { password: rawPassword });
      await router.kickActiveUser(customer.username).catch(() => null);
      routerSynced = true;
    } catch (routerError) {
      console.warn('[Reseller Portal] Customer password saved in DB; MikroTik sync deferred:', routerError.message);
    }

    return res.json({
      success: true,
      routerSynced,
      syncStatus: routerSynced ? 'synced' : 'pending_router_sync',
      message: routerSynced
        ? 'Customer password updated and synced to MikroTik.'
        : 'Customer password updated in database. Router sync will apply when MikroTik is reachable.'
    });
  } catch (error) {
    return handleError(res, error, 'Customer password update');
  }
}

function forbidCustomerDelete(_req, res) {
  return res.status(403).json({
    success: false,
    code: 'RESELLER_DELETE_FORBIDDEN',
    message: 'Resellers are not permitted to delete subscriber accounts.'
  });
}

async function oltDevices(req, res) {
  try {
    const tenantId = tenantContext.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
    if (!tenantId) return res.status(400).json({ success: false, message: 'Valid tenant context is required.' });
    const resellerId = Number(req.auth?.resellerId);
    if (!Number.isSafeInteger(resellerId) || resellerId < 1) {
      return res.status(403).json({ success: false, message: 'Verified reseller identity is required.' });
    }
    const result = await db.query(
      `SELECT DISTINCT d.id, d.name
       FROM network_devices d
       INNER JOIN public.pops p
         ON (to_jsonb(p)->>'olt_id')::bigint = d.id
        AND p.reseller_id = $1
        AND p.tenant_id = $2
       WHERE d.device_type = 'olt'
         AND d.tenant_id = $2
       ORDER BY d.name ASC, d.id ASC`,
      [resellerId, tenantId]
    );
    return res.json({ success: true, devices: result.rows || [] });
  } catch (error) {
    return handleError(res, error, 'load reseller OLT devices');
  }
}

async function downloadInvoicePdf(req, res) {
  return customerController.downloadInvoicePdf(req, res);
}

async function downloadReceiptPdf(req, res) {
  return customerController.downloadTransactionReceiptPdf(req, res);
}

async function listZones(req, res) {
  try {
    const tenantId = tenantContext.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
    const resellerId = Number(req.auth?.resellerId);
    if (!tenantId) return res.status(400).json({ success: false, message: 'Valid tenant context is required.' });
    if (!Number.isSafeInteger(resellerId) || resellerId < 1) return res.status(403).json({ success: false, message: 'Verified reseller identity is required.' });
    const popIds = resellerPopIds(req);
    const popFilter = req.query?.pop_id ? Number(req.query.pop_id) : null;
    if (popFilter && !popIds.includes(popFilter)) return res.json({ success: true, zones: [] });
    const params = popFilter ? [tenantId, [popFilter]] : [tenantId, popIds];
    const result = await db.query(
      `SELECT z.id, z.pop_id, z.name, z.code, CASE WHEN p.reseller_id IS NULL AND p.name='FAZ Main (Direct)' THEN 'Direct' ELSE p.name END AS pop_name
       FROM public.zones z
       INNER JOIN public.pops p ON p.id=z.pop_id AND p.tenant_id=z.tenant_id
       WHERE z.tenant_id=$1 AND z.is_active=TRUE AND z.pop_id=ANY($2::bigint[])
       ORDER BY LOWER(z.name) ASC, z.id ASC`,
      params
    );
    const rows = result.rows || [];
    const { loadSubZonesByZoneIds } = require('./zoneController');
    const subZoneMap = await loadSubZonesByZoneIds(db, tenantId, rows.map(z => z.id)).catch(() => new Map());
    const zones = rows.map(z => ({ ...z, sub_zones: subZoneMap.get(Number(z.id)) || [] }));
    return res.json({ success: true, zones });
  } catch (error) {
    return handleError(res, error, 'List reseller zones');
  }
}

async function updateCustomerContact(req, res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  const key = customerKey(req.params.id);
  const resellerId = Number(req.auth?.resellerId);
  const tenantId = tenantContext.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
  if (!key) return res.status(400).json({ success: false, message: 'Customer identifier is required.' });
  if (!Number.isSafeInteger(resellerId) || resellerId < 1) return res.status(403).json({ success: false, message: 'Verified reseller identity is required.' });
  if (!tenantId) return res.status(400).json({ success: false, message: 'Valid tenant context is required.' });

  const body = req.body || {};
  const hasOwn = k => Object.prototype.hasOwnProperty.call(body, k);
  try {
    const popIds = resellerPopIds(req);
    const found = await db.query(
      `SELECT c.id, c.full_name, c.phone, c.email, c.installation_address, c.zone_id, c.area_zone, c.pop_id
       FROM customers c
       INNER JOIN pops p ON p.id=c.pop_id
       WHERE (c.id::text=$1 OR LOWER(c.username)=LOWER($1))
         AND c.pop_id=ANY($2::bigint[])
         AND p.reseller_id=$3
         AND c.tenant_id=$4
       LIMIT 1`,
      [key, popIds, resellerId, tenantId]
    );
    const current = found.rows?.[0];
    if (!current) return res.status(404).json({ success: false, message: 'Customer not found.' });

    const fullName = (hasOwn('full_name') || hasOwn('fullName')) ? String(body.full_name ?? body.fullName ?? '').trim().slice(0, 200) : current.full_name;
    const phone = hasOwn('phone') ? String(body.phone || '').trim().slice(0, 40) : current.phone;
    const email = hasOwn('email') ? String(body.email || '').trim().slice(0, 254) : (current.email || '');
    const address = (hasOwn('installation_address') || hasOwn('installationAddress') || hasOwn('address'))
      ? String(body.installation_address ?? body.installationAddress ?? body.address ?? '').trim().slice(0, 1000)
      : (current.installation_address || '');
    let zoneId = current.zone_id ?? null;
    let areaZone = (hasOwn('area_zone') || hasOwn('areaZone'))
      ? String(body.area_zone ?? body.areaZone ?? '').trim().slice(0, 150)
      : (current.area_zone || '');

    if (!fullName) return res.status(400).json({ success: false, message: 'Full name is required.' });
    if (!phone) return res.status(400).json({ success: false, message: 'Phone number is required.' });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ success: false, message: 'Enter a valid email address.' });

    if (hasOwn('zone_id') || hasOwn('zoneId')) {
      const rawZ = body.zone_id !== undefined ? body.zone_id : body.zoneId;
      if (rawZ === null || String(rawZ).trim() === '') {
        zoneId = null;
      } else {
        const parsedZ = Number(rawZ);
        if (!Number.isSafeInteger(parsedZ) || parsedZ < 1) return res.status(400).json({ success: false, message: 'Invalid zone_id.' });
        const zRes = await db.query('SELECT id, name FROM public.zones WHERE id=$1 AND tenant_id=$2 AND pop_id=ANY($3::bigint[]) LIMIT 1', [parsedZ, tenantId, popIds]);
        if (!zRes.rows?.length) return res.status(400).json({ success: false, message: 'Selected zone is not assigned to your POPs.' });
        zoneId = zRes.rows[0].id;
        if (!hasOwn('area_zone') && !hasOwn('areaZone')) areaZone = String(zRes.rows[0].name || '').slice(0, 150);
      }
    }

    if (phone !== current.phone) {
      const dup = await db.query('SELECT id FROM customers WHERE id<>$1 AND phone=$2 AND tenant_id=$3 LIMIT 1', [current.id, phone, tenantId]);
      if (dup.rows?.length) {
        return res.status(409).json({ success: false, message: 'This phone number or username is already registered.' });
      }
    }

    const updated = await db.query(
      `UPDATE customers
       SET full_name=$1, phone=$2, email=$3, installation_address=$4, zone_id=$5, area_zone=$6, updated_at=NOW()
       WHERE id=$7 AND pop_id=ANY($8::bigint[]) AND tenant_id=$9
       RETURNING id, full_name, username, phone, email, installation_address, zone_id, area_zone, pop_id`,
      [fullName, phone, email || null, address || null, zoneId, areaZone || null, current.id, popIds, tenantId]
    );
    return res.json({ success: true, customer: updated.rows[0], message: 'Customer contact details updated.' });
  } catch (error) {
    return handleError(res, error, 'Update customer contact');
  }
}

async function kickCustomerSession(req, res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  const key = customerKey(req.params.id);
  const resellerId = Number(req.auth?.resellerId);
  const tenantId = tenantContext.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
  if (!key) return res.status(400).json({ success: false, message: 'Customer identifier is required.' });
  if (!Number.isSafeInteger(resellerId) || resellerId < 1) return res.status(403).json({ success: false, message: 'Verified reseller identity is required.' });
  if (!tenantId) return res.status(400).json({ success: false, message: 'Valid tenant context is required.' });

  try {
    const popIds = resellerPopIds(req);
    const found = await db.query(
      `SELECT c.id, c.username, c.router_id, c.pop_id
       FROM customers c
       INNER JOIN pops p ON p.id=c.pop_id
       WHERE (c.id::text=$1 OR LOWER(c.username)=LOWER($1))
         AND c.pop_id=ANY($2::bigint[])
         AND p.reseller_id=$3
         AND c.tenant_id=$4
       LIMIT 1`,
      [key, popIds, resellerId, tenantId]
    );
    const customer = found.rows?.[0];
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });

    const router = await customerController.getCustomerRouterService(customer);
    const result = await router.kickActiveUser(customer.username);
    return res.json({
      success: true,
      username: customer.username,
      kicked: Boolean(result !== false),
      message: 'Session disconnect command sent for ' + customer.username + '. Their router will reconnect shortly.'
    });
  } catch (error) {
    return handleError(res, error, 'Kick customer session');
  }
}

async function walletLedger(req, res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  const resellerId = Number(req.auth?.resellerId);
  const tenantId = tenantContext.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
  if (!Number.isSafeInteger(resellerId) || resellerId < 1) return res.status(403).json({ success: false, message: 'Verified reseller identity is required.' });
  if (!tenantId) return res.status(400).json({ success: false, message: 'Valid tenant context is required.' });
  try {
    const billingAccount = await ensureBillingAccount(resellerId);
    const [financeData, topupRequests] = await Promise.all([
      resellerFinanceService.inspect(resellerId),
      resellerFinanceService.listTopupRequests({ tenantId, resellerId })
    ]);
    return res.json({
      success: true,
      billingAccount,
      ledgerEntries: financeData?.ledgerEntries || [],
      settlements: financeData?.settlements || [],
      topupRequests
    });
  } catch (error) {
    return handleError(res, error, 'Reseller wallet ledger');
  }
}

async function listTopupRequests(req, res) {
  const resellerId = Number(req.auth?.resellerId);
  const tenantId = tenantContext.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
  if (!Number.isSafeInteger(resellerId) || resellerId < 1) return res.status(403).json({ success: false, message: 'Verified reseller identity is required.' });
  if (!tenantId) return res.status(400).json({ success: false, message: 'Valid tenant context is required.' });
  try {
    const requests = await resellerFinanceService.listTopupRequests({ tenantId, resellerId });
    return res.set('Cache-Control', 'no-store').json({ success: true, requests });
  } catch (error) {
    return handleError(res, error, 'List reseller top-up requests');
  }
}

async function createTopupRequest(req, res) {
  const resellerId = Number(req.auth?.resellerId);
  const tenantId = tenantContext.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
  if (!Number.isSafeInteger(resellerId) || resellerId < 1) return res.status(403).json({ success: false, message: 'Verified reseller identity is required.' });
  if (!tenantId) return res.status(400).json({ success: false, message: 'Valid tenant context is required.' });
  try {
    const b = req.body || {};
    const request = await resellerFinanceService.createTopupRequest({
      tenantId,
      resellerId,
      amount: b.amount,
      paymentMethod: b.payment_method ?? b.paymentMethod,
      referenceCode: b.reference_code ?? b.referenceCode ?? b.externalReference,
      notes: b.notes,
      requestType: b.request_type ?? b.requestType
    });
    return res.status(201).json({ success: true, request, message: 'Top-up request submitted. An administrator will verify and credit your account shortly.' });
  } catch (error) {
    return handleError(res, error, 'Create reseller top-up request');
  }
}

module.exports = {
  overview,
  renderDashboard,
  listCustomers,
  listZones,
  packages,
  createCustomer,
  getCustomer,
  renewCustomer,
  liveSession,
  paymentHistory,
  updateCustomerPassword,
  updateCustomerContact,
  kickCustomerSession,
  walletLedger,
  listTopupRequests,
  createTopupRequest,
  forbidCustomerDelete,
  oltDevices,
  downloadInvoicePdf,
  downloadReceiptPdf
};

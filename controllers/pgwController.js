"use strict";

const crypto = require("node:crypto");
const db = require("../db");
const tenantContext = require("../services/tenantContext");
const appSettings = require("../services/appSettings");
const pgw = require("../services/pgw");
const renewalService = require("../services/renewalService");
const referralService = require("../services/referralService");
const mikrotikService = require("../services/mikrotikService");
const customerSelfCareController = require("./customerSelfCareController");

const VALID_PURPOSES = new Set(["bill_payment", "wallet_topup", "hotspot_voucher"]);
const VALID_OUTCOMES = new Set(["success", "fail", "cancel", "ipn"]);

function clean(value, max = 120) {
  return String(value ?? "").trim().slice(0, max);
}

function moneyCents(value) {
  return Math.round(Number(value) * 100);
}

function centsToDecimal(cents) {
  const abs = Math.abs(Math.round(Number(cents) || 0));
  const sign = Number(cents) < 0 ? "-" : "";
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

function hasAtMostTwoDecimals(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return false;
  return Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
}

function normalizePhone(value) {
  const bn = "০১২৩৪৫৬৭৮৯";
  let digits = String(value || "")
    .replace(/[০-৯]/g, (ch) => String(bn.indexOf(ch)))
    .replace(/\D/g, "");
  if (digits.startsWith("880") && digits.length === 13) digits = "0" + digits.slice(3);
  return digits;
}

function normalizeMac(value) {
  const compact = String(value ?? "").trim().replace(/[:-]/g, "");
  return /^[0-9a-fA-F]{12}$/.test(compact)
    ? compact.match(/.{2}/g).join(":").toUpperCase()
    : "";
}

function hotspotDurationMs(validity) {
  const raw = String(validity || "").trim().toLowerCase();
  if (!raw) return 0;
  let total = 0;
  const rx = /(\d+)\s*(w|week|weeks|d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)/g;
  let match;
  while ((match = rx.exec(raw)) !== null) {
    const n = Number(match[1]);
    const unit = match[2];
    if (unit.startsWith("w")) total += n * 7 * 86400000;
    else if (unit.startsWith("d")) total += n * 86400000;
    else if (unit.startsWith("h")) total += n * 3600000;
    else if (unit.startsWith("m")) total += n * 60000;
    else if (unit.startsWith("s")) total += n * 1000;
  }
  if (total > 0) return total;
  const clock = raw.match(/^(?:(\d+)d\s*)?(\d{1,2}):(\d{2}):(\d{2})$/);
  if (clock) {
    return (
      Number(clock[1] || 0) * 86400000 +
      Number(clock[2]) * 3600000 +
      Number(clock[3]) * 60000 +
      Number(clock[4]) * 1000
    );
  }
  return 0;
}

function generateTranId() {
  return `PGW-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

function generateHotspotVoucherCode() {
  return "HS" + crypto.randomBytes(4).toString("hex").toUpperCase();
}

async function resolveBillSubscriber(identifier) {
  const input = clean(identifier, 120);
  if (!input) return null;
  const phone = normalizePhone(input);
  const result = await db.query(
    `SELECT c.id, c.username, c.password, c.full_name, c.email, c.phone,
            c.package_name, c.profile, c.monthly_bill, c.expiration_date, c.status,
            p.plan_name, p.price, p.duration_months, p.profile_name
       FROM customers c
       LEFT JOIN LATERAL (
         SELECT p.plan_name, p.price, p.duration_months, p.profile_name
           FROM packages p
          WHERE LOWER(p.profile_name) = LOWER(c.profile)
             OR LOWER(p.plan_name) = LOWER(c.package_name)
             OR LOWER(p.profile_name) = LOWER(c.package_name)
          ORDER BY CASE
            WHEN LOWER(p.profile_name) = LOWER(c.profile) THEN 0
            WHEN LOWER(p.plan_name) = LOWER(c.package_name) THEN 1
            ELSE 2
          END, p.id ASC
          LIMIT 1
       ) p ON TRUE
      WHERE LOWER(c.username) = LOWER($1)
         OR c.id::text = $1
         OR ($2 <> '' AND REGEXP_REPLACE(COALESCE(c.phone, ''), '[^0-9]', '', 'g')
              IN ($2, CASE WHEN LEFT($2, 1) = '0' THEN '880' || SUBSTRING($2 FROM 2) ELSE $2 END))
      ORDER BY CASE WHEN LOWER(c.username) = LOWER($1) THEN 0 ELSE 1 END
      LIMIT 2`,
    [input, phone]
  );
  if (!result.rows.length) return null;
  if (result.rows.length > 1) {
    return (
      result.rows.find((row) => String(row.username).toLowerCase() === input.toLowerCase()) ||
      null
    );
  }
  return result.rows[0];
}

function computeSubscriberBillAmount(customer) {
  const pkgPrice = Number(customer?.price);
  const monthly = Number(customer?.monthly_bill);
  const amount = Number.isFinite(pkgPrice) && pkgPrice > 0 ? pkgPrice : monthly;
  return Number.isFinite(amount) && amount > 0 ? Number(amount.toFixed(2)) : 0;
}

async function resolveHotspotPackageFromSettings(requestedPackageId) {
  const target = clean(requestedPackageId, 120);
  if (!target) return null;
  const metaRes = await db.query(
    "SELECT value FROM app_settings WHERE key = 'hotspot_profile_metadata' LIMIT 1"
  );
  let metadataMap = {};
  try {
    const parsed = JSON.parse(metaRes.rows[0]?.value || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      metadataMap = parsed;
    }
  } catch (_) {
    metadataMap = {};
  }

  const lower = target.toLowerCase();
  for (const [profileName, meta] of Object.entries(metadataMap)) {
    if (!meta || typeof meta !== "object") continue;
    const candidates = [
      profileName,
      meta.id,
      meta.profileId,
      meta.profile_id,
      meta.packageId,
      meta.package_id,
      meta.packageName,
      meta.package_name,
      meta.alias
    ]
      .map((v) => String(v ?? "").trim().toLowerCase())
      .filter(Boolean);
    if (candidates.includes(lower)) {
      const price = Number(meta.price);
      if (!Number.isFinite(price) || price <= 0) return null;
      let validity = String(meta.validityLabel || meta.validity_label || meta.validity || "").trim();
      if (!validity && meta.validityValue) {
        try {
          const hc = require("../services/hotspotProfileConfig");
          validity = String(
            hc.normalizeProfileValidity(meta.validityValue, meta.validityUnit)?.validity || ""
          ).trim();
        } catch (_) {}
      }
      const quota = Math.max(0, Number(meta.limitBytesTotal || meta.limit_bytes_total || 0));
      return {
        profileName,
        profileId: String(meta.id || meta.profileId || profileName),
        price: Number(price.toFixed(2)),
        validity: validity || "30d",
        quota
      };
    }
  }
  return null;
}

async function getPublicConfig(req, res) {
  try {
    const settings = await appSettings.getAllSettings();
    res.set("Cache-Control", "no-store, max-age=0");
    return res.json({
      success: true,
      ...pgw.getPublicPgwConfig(settings)
    });
  } catch (err) {
    console.error("[PGW] Failed to load public config:", err?.message || err);
    return res.status(503).json({
      success: false,
      message: "Payment gateway configuration is temporarily unavailable."
    });
  }
}

async function getSessionStatus(req, res) {
  res.set("Cache-Control", "no-store, max-age=0");
  const tranId = clean(req.params?.tranId, 120);
  if (!tranId) {
    return res.status(400).json({ success: false, message: "Transaction ID is required." });
  }
  try {
    const result = await db.query(
      `SELECT tran_id, provider, purpose, amount, currency, status,
              gateway_trx_id, mac_address, gateway_payload, credited_at, created_at
         FROM pgw_checkout_sessions
        WHERE tran_id = $1
        LIMIT 1`,
      [tranId]
    );
    const row = result.rows[0];
    if (!row) {
      return res.status(404).json({ success: false, message: "Checkout session was not found." });
    }
    const payload = row.gateway_payload && typeof row.gateway_payload === "object" ? row.gateway_payload : {};
    return res.json({
      success: true,
      session: {
        tran_id: row.tran_id,
        provider: row.provider,
        purpose: row.purpose,
        amount: Number(row.amount),
        currency: row.currency || "BDT",
        status: row.status,
        gateway_trx_id: row.gateway_trx_id || null,
        mac_address: row.mac_address || null,
        voucher_code: row.status === "completed" ? payload.voucherCode || null : null,
        package_id: payload.profileName || null,
        credited_at: row.credited_at || null,
        created_at: row.created_at || null
      }
    });
  } catch (err) {
    console.error("[PGW] Session lookup failed:", err?.message || err);
    return res.status(503).json({ success: false, message: "Unable to check payment status." });
  }
}

async function initiateCheckout(req, res) {
  res.set("Cache-Control", "no-store, max-age=0");
  try {
    const settings = await appSettings.getAllSettings();
    const publicCfg = pgw.getPublicPgwConfig(settings);
    if (!publicCfg.pgw_enabled || publicCfg.pgw_active_provider === "none") {
      return res.status(409).json({
        success: false,
        code: "PGW_DISABLED",
        message: "Online payment gateway is currently disabled."
      });
    }

    const provider = pgw.getProvider(publicCfg.pgw_active_provider);
    if (!provider) {
      return res.status(409).json({
        success: false,
        code: "PGW_PROVIDER_UNAVAILABLE",
        message: "Configured payment gateway provider is unavailable."
      });
    }

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const purpose = clean(body.purpose, 40).toLowerCase();
    if (!VALID_PURPOSES.has(purpose)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PURPOSE",
        message: "Payment purpose must be bill_payment, wallet_topup, or hotspot_voucher."
      });
    }

    let customerId = null;
    let packageId = null;
    let macAddress = null;
    let amount = 0;
    let customerMeta = { name: "Subscriber", phone: "01700000000", email: "billing@faznetwork.local" };
    const sessionMeta = {};

    if (purpose === "wallet_topup") {
      const token = customerSelfCareController.readToken(req);
      if (!token || token.type !== "pppoe") {
        return res.status(401).json({
          success: false,
          code: "AUTH_REQUIRED",
          message: "Please sign in to Customer Self-Care before topping up your wallet."
        });
      }
      const rawAmount = Number(body.amount);
      if (!Number.isFinite(rawAmount) || !hasAtMostTwoDecimals(rawAmount) || rawAmount < 100 || rawAmount > 100000) {
        return res.status(400).json({
          success: false,
          code: "INVALID_AMOUNT",
          message: "Wallet top-up amount must be between ৳100 and ৳100,000."
        });
      }
      const custRes = await db.query(
        "SELECT id, username, full_name, phone, email FROM customers WHERE LOWER(username) = LOWER($1) LIMIT 1",
        [token.sub]
      );
      const cust = custRes.rows[0];
      if (!cust) {
        return res.status(404).json({
          success: false,
          code: "CUSTOMER_NOT_FOUND",
          message: "Subscriber account was not found."
        });
      }
      customerId = Number(cust.id);
      amount = Number(rawAmount.toFixed(2));
      customerMeta = {
        name: cust.full_name || cust.username,
        phone: normalizePhone(cust.phone) || "01700000000",
        email: cust.email || "billing@faznetwork.local"
      };
      sessionMeta.returnOrigin = "selfcare";
      sessionMeta.username = cust.username;
    } else if (purpose === "bill_payment") {
      const token = customerSelfCareController.readToken(req);
      const identifier = clean(
        body.username || body.identifier || body.subscriberId || (token?.type === "pppoe" ? token.sub : ""),
        120
      );
      if (!identifier) {
        return res.status(400).json({
          success: false,
          code: "SUBSCRIBER_REQUIRED",
          message: "Enter your PPPoE username or Customer ID."
        });
      }
      const subscriber = await resolveBillSubscriber(identifier);
      if (!subscriber || !subscriber.username) {
        return res.status(404).json({
          success: false,
          code: "SUBSCRIBER_NOT_FOUND",
          message: "Subscriber account was not found."
        });
      }
      const billAmount = computeSubscriberBillAmount(subscriber);
      if (!(billAmount > 0)) {
        return res.status(400).json({
          success: false,
          code: "BILL_NOT_CONFIGURED",
          message: "Monthly bill amount is not configured for this subscriber."
        });
      }
      customerId = Number(subscriber.id);
      packageId = clean(subscriber.plan_name || subscriber.package_name || subscriber.profile, 120) || null;
      amount = billAmount;
      customerMeta = {
        name: subscriber.full_name || subscriber.username,
        phone: normalizePhone(subscriber.phone) || "01700000000",
        email: subscriber.email || "billing@faznetwork.local"
      };
      sessionMeta.returnOrigin = clean(body.origin, 30) === "selfcare" ? "selfcare" : "payment";
      sessionMeta.username = subscriber.username;
    } else if (purpose === "hotspot_voucher") {
      const requestedPkg = clean(body.package_id || body.profile_id || body.packageId || body.profileId, 120);
      if (!requestedPkg) {
        return res.status(400).json({
          success: false,
          code: "PACKAGE_REQUIRED",
          message: "Select a Hotspot package first."
        });
      }
      const hotspotPkg = await resolveHotspotPackageFromSettings(requestedPkg);
      if (!hotspotPkg) {
        return res.status(400).json({
          success: false,
          code: "PACKAGE_NOT_FOUND",
          message: "Selected Hotspot package is not available."
        });
      }
      const rawPhone = normalizePhone(body.phone || body.account_phone || "");
      if (rawPhone && !/^01\d{9}$/.test(rawPhone)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_PHONE",
          message: "Enter a valid 11-digit mobile number."
        });
      }
      const cleanName = clean(body.customer_name || body.customerName || body.name || "", 120);
      macAddress = normalizeMac(body.mac || body.mac_address || body.macAddress || "") || null;
      packageId = hotspotPkg.profileName;
      amount = hotspotPkg.price;
      customerMeta = {
        name: cleanName || "Hotspot User",
        phone: rawPhone || "01700000000",
        email: "hotspot@faznetwork.local"
      };
      sessionMeta.returnOrigin = "portal";
      sessionMeta.profileName = hotspotPkg.profileName;
      sessionMeta.profileId = hotspotPkg.profileId;
      sessionMeta.validity = hotspotPkg.validity;
      sessionMeta.quota = hotspotPkg.quota;
      sessionMeta.phone = rawPhone || "";
      sessionMeta.customerName = cleanName || "";
    }

    const tranId = generateTranId();
    const providerConfig = pgw.buildProviderConfig(provider.id, settings);
    const baseUrl = pgw.resolveBaseUrl(req, settings);
    const callbackUrls = pgw.buildCallbackUrls(baseUrl, provider.id, tranId);

    const inserted = await db.query(
      `INSERT INTO pgw_checkout_sessions
         (tran_id, provider, purpose, customer_id, package_id, mac_address, amount, currency, status, gateway_payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, 'BDT', 'initiated', $8::jsonb)
       RETURNING *`,
      [
        tranId,
        provider.id,
        purpose,
        customerId,
        packageId,
        macAddress,
        centsToDecimal(moneyCents(amount)),
        JSON.stringify({ initMeta: sessionMeta })
      ]
    );
    const sessionRow = inserted.rows[0];

    let initResult;
    try {
      initResult = await provider.initiateCheckout({
        session: sessionRow,
        config: providerConfig,
        callbackUrls,
        customer: customerMeta
      });
    } catch (providerErr) {
      await db
        .query(
          `UPDATE pgw_checkout_sessions
              SET status = 'failed',
                  gateway_payload = gateway_payload || $2::jsonb,
                  updated_at = NOW()
            WHERE id = $1 AND credited_at IS NULL`,
          [sessionRow.id, JSON.stringify({ initError: String(providerErr?.message || providerErr) })]
        )
        .catch(() => {});
      console.error(`[PGW:${provider.id}] Checkout initiation failed:`, providerErr?.message || providerErr);
      return res.status(502).json({
        success: false,
        code: providerErr?.code || "PGW_INIT_FAILED",
        message: providerErr?.message || "Unable to connect to the payment gateway right now."
      });
    }

    await db.query(
      `UPDATE pgw_checkout_sessions
          SET status = 'pending',
              gateway_payment_id = COALESCE($2, gateway_payment_id),
              gateway_payload = gateway_payload || $3::jsonb,
              updated_at = NOW()
        WHERE id = $1 AND credited_at IS NULL`,
      [
        sessionRow.id,
        initResult.gatewayPaymentId || null,
        JSON.stringify({ initResponse: initResult.raw || {} })
      ]
    );

    return res.status(201).json({
      success: true,
      tran_id: tranId,
      provider: provider.id,
      provider_label: provider.label,
      purpose,
      amount,
      checkout_url: initResult.checkoutUrl
    });
  } catch (err) {
    console.error("[PGW] Initiate checkout error:", err?.message || err);
    return res.status(503).json({
      success: false,
      code: "PGW_UNAVAILABLE",
      message: "Online payment initiation is temporarily unavailable."
    });
  }
}

function buildReturnRedirectUrl(session, statusLabel, extraParams = {}) {
  const payload = session?.gateway_payload && typeof session.gateway_payload === "object"
    ? session.gateway_payload
    : {};
  const initMeta = payload.initMeta && typeof payload.initMeta === "object" ? payload.initMeta : {};
  let basePath = "/payment";
  if (session?.purpose === "wallet_topup" || initMeta.returnOrigin === "selfcare") {
    basePath = "/customer/dashboard";
  } else if (session?.purpose === "hotspot_voucher" || initMeta.returnOrigin === "portal") {
    basePath = "/portal";
  } else if (session?.purpose === "saas_renewal" || initMeta.returnOrigin === "saas_billing") {
    basePath = "/admin/billing-plan";
  }
  const qs = new URLSearchParams();
  qs.set("pgw_status", statusLabel);
  if (session?.tran_id) qs.set("tran_id", session.tran_id);
  for (const [k, v] of Object.entries(extraParams)) {
    if (v !== undefined && v !== null && String(v) !== "") {
      qs.set(k, String(v));
    }
  }
  return `${basePath}?${qs.toString()}`;
}

async function fulfillVerifiedPgwSession(tranId, verifiedResult, options = {}) {
  const dbModule = options.db || db;
  const postCommitEffects = {
    referredCustomerId: null,
    paymentAmount: 0,
    pppoeRouterSync: null,
    hotspotRouterSync: null,
    voucherCode: null,
    glEntry: null
  };

  const txResult = await dbModule.withTransaction(async (client) => {
    const lockRes = await client.query(
      "SELECT * FROM pgw_checkout_sessions WHERE tran_id = $1 FOR UPDATE",
      [tranId]
    );
    const locked = lockRes.rows[0];
    if (!locked) {
      throw Object.assign(new Error("PGW checkout session not found."), { code: "PGW_SESSION_NOT_FOUND" });
    }

    if (locked.credited_at !== null || locked.status === "completed") {
      const existingPayload = locked.gateway_payload && typeof locked.gateway_payload === "object"
        ? locked.gateway_payload
        : {};
      return {
        alreadyFulfilled: true,
        session: locked,
        voucherCode: existingPayload.voucherCode || null
      };
    }

    const tenantId = require("../services/tenantContext").requireTenantId();
    if (tenantId !== Number(locked.tenant_id) || !require("../services/pgw/settlement").reconciles(locked,verifiedResult)) {
      throw Object.assign(new Error("Settlement does not match the locked checkout."), {code:"PGW_SETTLEMENT_MISMATCH"});
    }
    const amountCents = moneyCents(locked.amount);
    const amountDecimal = centsToDecimal(amountCents);
    const amountNumber = amountCents / 100;
    const channel = pgw.mapProviderToChannel(locked.provider);
    const safeGatewayTrx = verifiedResult.gatewayTrxId;
    const txLedgerTrxId = clean(`PGW-${locked.tran_id}`, 100);
    const existingPayload = locked.gateway_payload && typeof locked.gateway_payload === "object"
      ? locked.gateway_payload
      : {};
    const initMeta = existingPayload.initMeta && typeof existingPayload.initMeta === "object"
      ? existingPayload.initMeta
      : {};

    if (locked.purpose === "saas_renewal") {
      // PR3: root-collected SaaS subscription. Idempotent via invoice lock
      // + alreadyFulfilled session guard above.
      const invoiceId = Number(initMeta.saasInvoiceId || 0);
      if (!invoiceId) throw Object.assign(new Error("SaaS invoice missing on checkout session."), { code: "SAAS_INVOICE_MISSING" });
      await require("../services/saasBillingService").markInvoicePaid(invoiceId, {
        method: `pgw_${locked.provider}`, ref: safeGatewayTrx, amountCents
      }, { client });
    } else if (locked.purpose === "wallet_topup") {
      const custRes = await client.query(
        "SELECT id, username, phone, wallet_balance FROM customers WHERE id = $1 FOR UPDATE",
        [locked.customer_id]
      );
      const customer = custRes.rows[0];
      if (!customer) {
        throw Object.assign(new Error("Customer not found for wallet top-up."), { code: "CUSTOMER_NOT_FOUND" });
      }
      const prevCents = moneyCents(customer.wallet_balance || 0);
      const nextDecimal = centsToDecimal(prevCents + amountCents);

      const upd = await client.query(
        "UPDATE customers SET wallet_balance = $1::numeric, updated_at = NOW() WHERE id = $2 AND wallet_balance = $3::numeric RETURNING wallet_balance",
        [nextDecimal, customer.id, centsToDecimal(prevCents)]
      );
      if (upd.rowCount !== 1) {
        throw Object.assign(new Error("Concurrent wallet update conflict."), { code: "WALLET_CONFLICT" });
      }

      await client.query(
        `INSERT INTO customer_wallet_transactions
           (customer_id, type, amount, balance_after, reference_trx_id, note, created_by, idempotency_key)
         VALUES ($1, 'topup', $2::numeric, $3::numeric, $4, $5, $6, $7)`,
        [
          customer.id,
          amountDecimal,
          nextDecimal,
          safeGatewayTrx,
          `Online PGW top-up via ${locked.provider} (${safeGatewayTrx})`,
          `pgw:${locked.provider}`,
          `pgw:${locked.tran_id}`
        ]
      );

      await client.query(
        `INSERT INTO transactions
           (channel, trx_id, sender_phone, amount, status, matched_username, service_type, claim_flow, used, claimed_at, claimed_by)
         VALUES ($1, $2, $3, $4::numeric, 'PAID', $5, 'pppoe', 'wallet', TRUE, NOW(), $5)`,
        [channel, txLedgerTrxId, customer.phone || null, amountDecimal, customer.username]
      );

      postCommitEffects.referredCustomerId = Number(customer.id);
      postCommitEffects.paymentAmount = amountNumber;
      postCommitEffects.glEntry = { kind: "wallet_topup", sourceId: "pgw:" + locked.tran_id, amount: amountNumber, channel, tenantId: locked.tenant_id };
    } else if (locked.purpose === "bill_payment") {
      const tenant = require("../services/tenantContext").requireTenantId();
      if (Number(locked.tenant_id) !== tenant) throw new Error("Invalid payment tenant");
      const custRes = await client.query(
        `SELECT c.id, c.username, c.password, c.billing_cycle, c.billing_duration_days, c.static_ip,
                COALESCE(r.router_id::text, NULLIF(BTRIM(c.router_id::text), '')) AS target_router_id, c.phone, c.package_name, c.profile, c.expiration_date,
                p.duration_months, p.profile_name AS pkg_profile
           FROM customers c
           LEFT JOIN public.pops r ON r.id=c.pop_id AND r.tenant_id=$2
           LEFT JOIN packages p ON LOWER(p.plan_name)=LOWER(c.package_name) AND p.tenant_id=$2
          WHERE c.id = $1 AND c.tenant_id=$2
          LIMIT 1 FOR UPDATE OF c`,
        [locked.customer_id, tenant]
      );
      const customer = custRes.rows[0];
      if (!customer) {
        throw Object.assign(new Error("Customer not found for bill payment."), { code: "CUSTOMER_NOT_FOUND" });
      }
      const durationMonths = Math.max(1, Number.parseInt(String(customer.duration_months || 1), 10) || 1);
      const nextExpiry = renewalService.cycleExpiry(customer.expiration_date, { ...customer, durationMonths });
      const activeProfile = clean(customer.pkg_profile || customer.profile || customer.package_name, 100);

      await client.query(
        `UPDATE customers
            SET status = 'active',
                billing_status = 'paid',
                profile = COALESCE(NULLIF($2, ''), profile),
                expiration_date = $3::date,
                paid_until = $3::date,
                pending_pgw_sync = $4,
                pgw_retry_at = NOW()+INTERVAL '5 minutes',
                last_paid_at = NOW(),
                fup_throttled = FALSE,
                fup_throttled_at = NULL,
                fup_active_profile = NULL,
                fup_warned_at = NULL,
                fup_notice_sent_at = NULL,
                fup_warn_only_sent_at = NULL,
                fup_manual_forced = FALSE,
                fup_cycle_bytes = 0,
                fup_cycle_start = NULL,
                updated_at = NOW()
          WHERE id = $1 AND tenant_id=$5`,
        [customer.id, activeProfile, nextExpiry, locked.tran_id, tenant]
      );

      await client.query(
        `UPDATE pppoe_users
            SET status = 'active',
                disabled = FALSE,
                billing_status = 'paid',
                profile = COALESCE(NULLIF($2, ''), profile),
                expiry_date = $3::date,
                paid_until = $3::date,
                last_paid_at = NOW(),
                updated_at = NOW()
          WHERE LOWER(username) = LOWER($1)`,
        [customer.username, activeProfile, nextExpiry]
      );

      await client.query(
        `INSERT INTO transactions
           (channel, trx_id, sender_phone, amount, status, matched_username, service_type, claim_flow, used, claimed_at, claimed_by)
         VALUES ($1, $2, $3, $4::numeric, 'PAID', $5, 'pppoe', 'pppoe', TRUE, NOW(), $5)`,
        [channel, txLedgerTrxId, customer.phone || null, amountDecimal, customer.username]
      );

      postCommitEffects.referredCustomerId = Number(customer.id);
      postCommitEffects.paymentAmount = amountNumber;
      postCommitEffects.invoice = {
        tenantId: locked.tenant_id,
        customer: { ...customer, expiration_date: nextExpiry },
        amount: amountNumber,
        paidAmount: amountNumber,
        sourceType: "transaction",
        sourceId: txLedgerTrxId
      };
      postCommitEffects.glEntry = { kind: "payment", sourceId: "trx:" + txLedgerTrxId, amount: amountNumber, channel, tenantId: locked.tenant_id };
      postCommitEffects.pppoeRouterSync = {
        ...customer, tenant_id: tenant, pending_pgw_sync: locked.tran_id,
        profile: activeProfile, expiration_date: nextExpiry
      };
    } else if (locked.purpose === "hotspot_voucher") {
      const mac = normalizeMac(locked.mac_address || "");
      const phone = normalizePhone(initMeta.phone || "");
      const customerName = clean(initMeta.customerName || "", 120);
      const profileName = clean(initMeta.profileName || locked.package_id || "default", 100);
      const profileId = clean(initMeta.profileId || profileName, 100);
      const validity = clean(initMeta.validity || "30d", 50);
      const quota = Math.max(0, Number(initMeta.quota || 0));
      const voucherCode = mac || generateHotspotVoucherCode();
      const durationMs = hotspotDurationMs(validity);
      const nextExpiry = durationMs > 0 ? new Date(Date.now() + durationMs) : null;
      const comment = `FAZ|PGW|${locked.tran_id}|PROFILE=${profileName}`;

      const txInsert = await client.query(
        `INSERT INTO transactions
           (channel, trx_id, sender_phone, amount, status, matched_username, service_type, claim_flow, used, claimed_at, claimed_by)
         VALUES ($1, $2, $3, $4::numeric, 'processed', $5, 'hotspot', 'hotspot', TRUE, NOW(), $5)
         RETURNING id`,
        [channel, txLedgerTrxId, phone || null, amountDecimal, voucherCode]
      );
      const transactionRowId = txInsert.rows[0].id;

      let voucherRow = null;
      if (mac) {
        const existingRes = await client.query(
          `SELECT * FROM hotspot_vouchers
            WHERE LOWER(COALESCE(mac_address, '')) = LOWER($1)
               OR LOWER(COALESCE(username, '')) = LOWER($1)
            ORDER BY id DESC
            LIMIT 1
            FOR UPDATE`,
          [mac]
        );
        const existing = existingRes.rows[0];
        if (existing) {
          const priorExp = existing.expires_at ? new Date(existing.expires_at) : null;
          const stackedExpiry =
            durationMs > 0
              ? priorExp && !Number.isNaN(priorExp.getTime()) && priorExp.getTime() > Date.now()
                ? new Date(priorExp.getTime() + durationMs)
                : new Date(Date.now() + durationMs)
              : null;
          const updVoucher = await client.query(
            `UPDATE hotspot_vouchers
                SET username = $1,
                    password = $1,
                    profile = $2,
                    profile_id = $3,
                    validity = $4::varchar,
                    price = $5::numeric,
                    status = 'pending_claim',
                    comment = $6,
                    phone = COALESCE(NULLIF($7, ''), NULLIF(phone, ''), 'Unlinked'),
                    customer_name = COALESCE(NULLIF($8, ''), customer_name),
                    time_limit = NULLIF($4::varchar, ''),
                    data_limit = NULLIF($9, ''),
                    mac_address = $1,
                    expires_at = $10::timestamptz,
                    expired_at = NULL,
                    pre_expiry_notified = FALSE,
                    transaction_id = $11::bigint,
                    cleanup_status = 'not_required',
                    cleanup_error = NULL,
                    router_removed_at = NULL,
                    updated_at = NOW()
              WHERE id = $12::bigint
              RETURNING *`,
            [
              mac,
              profileName,
              profileId,
              validity,
              amountDecimal,
              comment,
              phone,
              customerName,
              quota ? String(quota) : "",
              stackedExpiry,
              transactionRowId,
              existing.id
            ]
          );
          voucherRow = updVoucher.rows[0];
        }
      }

      if (!voucherRow) {
        const voucherStatus = mac ? "pending_claim" : "unused";
        const insVoucher = await client.query(
          `INSERT INTO hotspot_vouchers
             (username, password, profile, profile_id, validity, price, status, comment, phone, customer_name, server, time_limit, data_limit, mac_address, expires_at, cleanup_status, transaction_id)
           VALUES ($1, $1, $2, $3, $4::varchar, $5::numeric, $6, $7, COALESCE(NULLIF($8, ''), 'Unlinked'), NULLIF($9, ''), 'all', NULLIF($4::varchar, ''), NULLIF($10, ''), $11, $12::timestamptz, 'not_required', $13::bigint)
           RETURNING *`,
          [
            voucherCode,
            profileName,
            profileId,
            validity,
            amountDecimal,
            voucherStatus,
            comment,
            phone,
            customerName,
            quota ? String(quota) : "",
            mac || null,
            mac ? nextExpiry : null,
            transactionRowId
          ]
        );
        voucherRow = insVoucher.rows[0];
      }

      await client.query(
        `INSERT INTO hotspot_voucher_payments (transaction_id, voucher_id, phone, amount)
         VALUES ($1::bigint, $2::bigint, COALESCE(NULLIF($3, ''), 'Unlinked'), $4::numeric)
         ON CONFLICT (transaction_id) DO UPDATE
           SET voucher_id = EXCLUDED.voucher_id,
               phone = EXCLUDED.phone,
               amount = EXCLUDED.amount`,
        [transactionRowId, voucherRow.id, phone, amountDecimal]
      );

      postCommitEffects.voucherCode = voucherCode;
      postCommitEffects.glEntry = { kind: "payment", sourceId: "trx:" + txLedgerTrxId, amount: amountNumber, channel, hotspot: true, tenantId: locked.tenant_id };
      postCommitEffects.hotspotRouterSync = {
        voucherId: voucherRow.id,
        voucherCode,
        mac,
        profileName,
        validity,
        quota,
        comment,
        expiresAt: voucherRow.expires_at || nextExpiry
      };
    }

    const mergedPayload = {
      ...existingPayload,
      verifyResponse: verifiedResult.raw || {},
      ...(postCommitEffects.voucherCode ? { voucherCode: postCommitEffects.voucherCode } : {})
    };

    const updatedSession = await client.query(
      `UPDATE pgw_checkout_sessions
          SET status = 'completed',
              credited_at = NOW(),
              gateway_payment_id = COALESCE($2, gateway_payment_id),
              gateway_trx_id = COALESCE($3, gateway_trx_id),
              gateway_payload = $4::jsonb,
              updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [
        locked.id,
        verifiedResult.gatewayPaymentId || null,
        safeGatewayTrx || null,
        JSON.stringify(mergedPayload)
      ]
    );

    return {
      alreadyFulfilled: false,
      session: updatedSession.rows[0],
      voucherCode: postCommitEffects.voucherCode
    };
  });

  if (!txResult.alreadyFulfilled && postCommitEffects.invoice) {
    void require("../services/invoiceService").issueInvoiceSafe(postCommitEffects.invoice);
  }
  if (!txResult.alreadyFulfilled && postCommitEffects.glEntry) {
    const gl = require("../services/glService");
    const g = postCommitEffects.glEntry;
    void gl.postSafely(g.kind === "wallet_topup"
      ? gl.walletTopupEntry(g) : gl.paymentEntry(g));
  }
  if (!txResult.alreadyFulfilled) {
    if (postCommitEffects.referredCustomerId && postCommitEffects.paymentAmount > 0) {
      Promise.resolve(
        (options.referralService || referralService).creditReferralBonusIfEligible({
          referredCustomerId: postCommitEffects.referredCustomerId,
          paymentAmount: postCommitEffects.paymentAmount
        })
      ).catch((err) => {
        console.warn("[PGW] Non-blocking referral bonus check failed:", err?.message || err);
      });
    }

    if (postCommitEffects.pppoeRouterSync) {
      try {
        const target = postCommitEffects.pppoeRouterSync;
        const provisioning = require("../services/pgwProvisioning");
        if (options.mikrotikService) await provisioning.provision(target,dbModule,options.mikrotikService);
        else await provisioning.syncPending(target.id,target.pending_pgw_sync,dbModule);
      } catch (err) {
        console.warn("[PGW] Provisioning pending automatic retry:", err.message);
      }
    }

    if (postCommitEffects.hotspotRouterSync) {
      const hs = postCommitEffects.hotspotRouterSync;
      const routerSvc = options.mikrotikService || mikrotikService;
      if (hs.mac && typeof routerSvc.rechargeHotspotUser === "function") {
        Promise.resolve(
          routerSvc.rechargeHotspotUser({
            username: hs.mac,
            previousUsername: hs.mac,
            macAddress: hs.mac,
            profile: hs.profileName,
            validity: hs.validity,
            limitBytesTotal: hs.quota,
            comment: hs.comment,
            server: "all"
          })
        )
          .then(() =>
            dbModule.query(
              "UPDATE hotspot_vouchers SET status = 'active', first_login_at = COALESCE(first_login_at, NOW()), updated_at = NOW() WHERE id = $1",
              [hs.voucherId]
            )
          )
          .catch((err) => {
            console.warn("[PGW] Non-blocking Hotspot MikroTik provisioning deferred:", err?.message || err);
          });
      } else if (!hs.mac && typeof routerSvc.createHotspotUser === "function") {
        Promise.resolve(
          routerSvc.createHotspotUser({
            name: hs.voucherCode,
            password: hs.voucherCode,
            profile: hs.profileName,
            limitUptime: hs.validity,
            limitBytesTotal: hs.quota,
            comment: hs.comment
          })
        ).catch((err) => {
          console.warn("[PGW] Non-blocking Hotspot voucher RouterOS sync deferred:", err?.message || err);
        });
      }
    }
  }

    // Non-blocking PDF delivery for a PPPoE payment: email the receipt and
    // send a payment confirmation carrying the signed PDF link. Hotspot
    // voucher purchases have no customer_id and are skipped.
    if (txResult.session && txResult.session.customer_id) {
      (async () => {
        try {
          const { loadCustomerForInvoice } = require("./customerController");
          const customer = await loadCustomerForInvoice(txResult.session.customer_id);
          if (!customer) return;
          const channel = pgw.mapProviderToChannel(txResult.session.provider);
          const tx = { trx_id: `PGW-${txResult.session.tran_id}`, channel, amount: Number(txResult.session.amount || 0), status: "PAID", created_at: new Date() };
          const pdfNotify = await require("../services/invoicePdfNotification").sendInvoicePdfNotification({ customer, transaction: tx, event: "payment", req: null });
          const pdfSuffix = require("../services/invoicePdfNotification").pdfLinkSuffix(pdfNotify);
          const companyName = await require("../services/tenantBrand").getTenantCompanyName();
          require("../services/notificationDispatcher").dispatchNotification({
            userType: "pppoe",
            event: "payment",
            customer,
            to: customer.whatsapp_phone || customer.phone,
            username: customer.username,
            message: `Your ${companyName ? companyName + " " : ""}payment of ৳${Number(tx.amount).toFixed(2)} via ${txResult.session.provider} is complete.` + pdfSuffix,
            variables: { name: customer.full_name || customer.username, username: customer.username, amount: tx.amount, gateway: txResult.session.provider, trx_id: tx.trx_id }
          });
        } catch (err) {
          console.warn("[PGW] Non-blocking invoice PDF notification failed:", err?.message || err);
        }
      })();
    }

  return txResult;
}

async function resolveSessionForCallback(providerId, params) {
  const tranId = clean(
    params.tran_id || params.mer_txnid || params.value_a || params.merchantInvoiceNumber,
    120
  );
  if (tranId) {
    const byTran = await db.query(
      "SELECT * FROM pgw_checkout_sessions WHERE tran_id = $1 LIMIT 1",
      [tranId]
    );
    if (byTran.rows[0]) return byTran.rows[0];
  }
  const paymentId = clean(params.paymentID || params.val_id, 160);
  if (paymentId) {
    const byPayId = await db.query(
      "SELECT * FROM pgw_checkout_sessions WHERE provider = $1 AND gateway_payment_id = $2 ORDER BY id DESC LIMIT 1",
      [providerId, paymentId]
    );
    if (byPayId.rows[0]) return byPayId.rows[0];
  }
  return null;
}

async function handleCallback(req, res) {
  res.set("Cache-Control", "no-store, max-age=0");
  const providerId = clean(req.params?.provider, 40).toLowerCase();
  const outcome = clean(req.params?.outcome, 20).toLowerCase();
  const isIpn = outcome === "ipn";

  if (!VALID_OUTCOMES.has(outcome)) {
    return res.status(404).json({ success: false, message: "Unknown callback outcome." });
  }

  const provider = pgw.getProvider(providerId);
  if (!provider) {
    return res.status(404).json({ success: false, message: "Unknown payment gateway provider." });
  }

  const callbackParams = {
    ...(req.query && typeof req.query === "object" ? req.query : {}),
    ...(req.body && typeof req.body === "object" ? req.body : {})
  };

  try {
    // The session is the authority on which tenant this callback belongs
    // to — NOT the Host header. A gateway may call back on the root host
    // (stale callback URL, misconfigured PUBLIC_BASE_URL); looking the
    // session up under that host's tenant would 404 a paid tenant-2
    // checkout. So the lookup runs unscoped by tran_id, and everything
    // after it runs inside the session's own tenant context (settings,
    // provider creds, fulfillment).
    const session = await tenantContext.runUnscoped(() => resolveSessionForCallback(providerId, callbackParams));
    if (!session) {
      if (isIpn) {
        return res.status(404).json({ success: false, message: "Checkout session not found." });
      }
      return res.redirect(303, "/payment?pgw_status=failed&reason=session_not_found");
    }

    const sessionTenantId = tenantContext.parseValidTenantId(session.tenant_id);
    if (!sessionTenantId) {
      if (isIpn) {
        return res.status(400).json({ success: false, message: "Checkout session is missing a valid tenant." });
      }
      return res.redirect(303, "/payment?pgw_status=failed&reason=invalid_tenant");
    }
    const callbackWork = { session, provider, providerId, outcome, isIpn, callbackParams };
    return await tenantContext.runWithTenant(sessionTenantId, () =>
      handleCallbackForSession(req, res, callbackWork));
  } catch (err) {
    console.error(`[PGW:${providerId}:${outcome}] Callback handling error:`, err?.message || err);
    if (isIpn) {
      return res.status(503).json({
        success: false,
        message: "Temporary error verifying payment callback."
      });
    }
    return res.redirect(303, "/payment?pgw_status=error");
  }
}

async function handleCallbackForSession(req, res, { session, provider, providerId, outcome, isIpn, callbackParams }) {
    if (session.provider !== providerId) {
      if (isIpn) {
        return res.status(400).json({ success: false, message: "Provider mismatch." });
      }
      return res.redirect(303, buildReturnRedirectUrl(session, "failed"));
    }

    if (outcome === "fail" || outcome === "cancel") {
      const targetStatus = outcome === "cancel" ? "cancelled" : "failed";
      await db.query(
        `UPDATE pgw_checkout_sessions
            SET status = $2,
                gateway_payload = gateway_payload || $3::jsonb,
                updated_at = NOW()
          WHERE id = $1
            AND status IN ('initiated', 'pending')
            AND credited_at IS NULL`,
        [session.id, targetStatus, JSON.stringify({ callbackOutcome: outcome })]
      );
      const latest = await db.query(
        "SELECT status, credited_at FROM pgw_checkout_sessions WHERE id = $1 LIMIT 1",
        [session.id]
      );
      const finalStatus = latest.rows[0]?.credited_at ? "completed" : targetStatus;
      return res.redirect(303, buildReturnRedirectUrl(session, finalStatus));
    }

    // Fast idempotency shortcut if already verified & credited
    if (session.status === "completed" && session.credited_at !== null) {
      const existingVoucher = session.gateway_payload?.voucherCode || "";
      if (isIpn) {
        return res.status(200).json({
          success: true,
          tran_id: session.tran_id,
          status: "completed",
          already_fulfilled: true
        });
      }
      return res.redirect(
        303,
        buildReturnRedirectUrl(session, "completed", existingVoucher ? { voucher: existingVoucher } : {})
      );
    }

    const settings = await appSettings.getAllSettings();
    const providerConfig = pgw.buildProviderConfig(providerId, settings);
    const verified = await provider.verifyPayment({
      session,
      callbackParams,
      config: providerConfig
    });

    if (!require("../services/pgw/settlement").reconciles(session,verified)) {
      const failedStatus = verified.status === "cancelled" ? "cancelled" : "failed";
      await db.query(
        `UPDATE pgw_checkout_sessions
            SET status = $2,
                gateway_payload = gateway_payload || $3::jsonb,
                updated_at = NOW()
          WHERE id = $1
            AND status IN ('initiated', 'pending')
            AND credited_at IS NULL`,
        [
          session.id,
          failedStatus,
          JSON.stringify({ verifyFailure: verified.reason || "unverified", raw: verified.raw || {} })
        ]
      );
      if (isIpn) {
        return res.status(400).json({
          success: false,
          tran_id: session.tran_id,
          status: failedStatus,
          reason: verified.reason || "Verification failed"
        });
      }
      return res.redirect(303, buildReturnRedirectUrl(session, failedStatus));
    }

    const fulfilled = await fulfillVerifiedPgwSession(session.tran_id, verified);
    if (isIpn) {
      return res.status(200).json({
        success: true,
        tran_id: session.tran_id,
        status: "completed",
        already_fulfilled: Boolean(fulfilled.alreadyFulfilled)
      });
    }
    return res.redirect(
      303,
      buildReturnRedirectUrl(
        fulfilled.session,
        "completed",
        fulfilled.voucherCode ? { voucher: fulfilled.voucherCode } : {}
      )
    );
}

module.exports = {
  getPublicConfig,
  getSessionStatus,
  initiateCheckout,
  handleCallback,
  fulfillVerifiedPgwSession,
  buildReturnRedirectUrl
};

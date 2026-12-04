const crypto = require("node:crypto");
const db = require("../db");
const payments = require("./paymentController");

const buckets = new Map();
const SESSION_TTL_MS = 5 * 60 * 1000;

function limited(req, key, limit = 8) {
  const now = Date.now();
  const id = String(req.ip || "unknown") + ":" + key;
  let bucket = buckets.get(id);
  if (!bucket || now - bucket.start >= 60_000) bucket = { start: now, count: 0 };
  bucket.count++;
  buckets.set(id, bucket);
  if (buckets.size > 5000) {
    for (const [key, value] of buckets) {
      if (now - value.start > 120_000) buckets.delete(key);
      if (buckets.size <= 4000) break;
    }
  }
  return bucket.count <= limit;
}
function fail(res, status, message, extra = {}) {
  return res.status(status).set("Cache-Control", "no-store").json({ success: false, message, ...extra });
}
function clean(v, max = 120) { return String(v ?? "").trim().slice(0, max); }
function normalizePhone(v) {
  const bn = "০১২৩৪৫৬৭৮৯";
  let s = String(v || "").replace(/[০-৯]/g, ch => String(bn.indexOf(ch))).replace(/\D/g, "");
  if (s.startsWith("880") && s.length === 13) s = "0" + s.slice(3);
  return s;
}
async function resolveSubscriber(identifier) {
  const input = clean(identifier, 120);
  if (!input) return null;
  const phone = normalizePhone(input);
  const result = await db.query(
    `SELECT c.id,c.username,c.full_name,c.package_name,c.monthly_bill,c.expiration_date,c.status,c.phone,
            p.plan_name,p.price,p.duration_months,p.profile_name
       FROM customers c
       LEFT JOIN packages p ON LOWER(p.plan_name)=LOWER(c.package_name)
      WHERE LOWER(c.username)=LOWER($1)
         OR ($2<>'' AND REGEXP_REPLACE(COALESCE(c.phone,''),'[^0-9]','','g') IN ($2, CASE WHEN LEFT($2,1)='0' THEN '880'||SUBSTRING($2 FROM 2) ELSE $2 END))
      ORDER BY CASE WHEN LOWER(c.username)=LOWER($1) THEN 0 ELSE 1 END
      LIMIT 2`,
    [input, phone]
  );
  if (!result.rows.length) return null;
  if (result.rows.length > 1) {
    const exact = result.rows.find(row => String(row.username).toLowerCase() === input.toLowerCase());
    return exact || null;
  }
  return result.rows[0];
}
function getBillAmount(customer) {
  const packagePrice = Number(customer.price);
  const monthlyBill = Number(customer.monthly_bill);
  // A zero-priced or missing package row must not override a valid customer bill.
  const amount = Number.isFinite(packagePrice) && packagePrice > 0 ? packagePrice : monthlyBill;
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}
function publicSubscriber(customer) {
  const amount = getBillAmount(customer);
  return {
    username: String(customer.username),
    name: String(customer.full_name || customer.username),
    package: String(customer.plan_name || customer.package_name || ""),
    amount,
    expiryDate: customer.expiration_date || null,
    status: String(customer.status || "active").toLowerCase()
  };
}
async function getPaymentSettings() {
  const keys = ["mfs_bkash_number", "mfs_nagad_number", "mfs_rocket_number", "mfs_upay_number", "payment_verification_method"];
  const result = await db.query("SELECT key,value FROM app_settings WHERE key=ANY($1::varchar[])", [keys]);
  const values = Object.fromEntries((result.rows || []).map(row => [row.key, row.value]));
  const providers = {};
  for (const id of ["bkash", "nagad", "rocket", "upay"]) {
    const number = clean(values["mfs_" + id + "_number"], 80);
    providers[id] = { enabled: Boolean(number), number };
  }
  const configuredMethod = clean(values.payment_verification_method, 24).toLowerCase();
  const verificationMethod = ["sender_phone", "phone", "phone_number"].includes(configuredMethod) ? "senderPhoneNumber" : "transactionId";
  return { providers, verificationMethod };
}
async function paymentSettings(req, res) {
  try {
    const { providers, verificationMethod } = await getPaymentSettings();
    const accounts = Object.fromEntries(Object.entries(providers).map(([id, item]) => [id, item.number]));
    const mfs = Object.entries(providers).filter(([, item]) => item.enabled).map(([id, item]) => ({ id, name: id, enabled: true, number: item.number }));
    return res.set("Cache-Control", "no-store").json({ success: true, providers, accounts, mfs, verificationMethod });
  } catch (error) {
    console.error("[Public Payment Settings]", error?.message || error);
    return fail(res, 503, "Payment methods are temporarily unavailable.");
  }
}
async function checkSubscriber(req, res) {
  if (!limited(req, "pppoe-check", 10)) return fail(res, 429, "Too many attempts. Please try again in one minute.");
  try {
    const identifier = clean(req.body?.identifier || req.body?.username || req.body?.customer_id || req.body?.subscriberId);
    if (!identifier) return fail(res, 400, "Enter your subscriber username or ID.");
    const customer = await resolveSubscriber(identifier);
    if (!customer || !customer.username || !customer.plan_name) return fail(res, 404, "Subscriber account not found. Please check your username or ID.");
    return res.set("Cache-Control", "no-store").json({ success: true, subscriber: publicSubscriber(customer) });
  } catch (error) {
    console.error("[Public PPPoE Bill Check]", error?.message || error);
    return fail(res, 503, "Unable to retrieve your bill right now. Please try again later.");
  }
}
async function createPaymentSession(req, res) {
  if (!limited(req, "pppoe-payment-session", 10)) return fail(res, 429, "Too many payment sessions. Please try again shortly.");
  try {
    const username = clean(req.body?.username || req.body?.identifier || req.body?.subscriberId);
    const provider = clean(req.body?.provider || req.body?.paymentMethod, 20).toLowerCase();
    if (!username || !["bkash", "nagad", "rocket", "upay"].includes(provider)) {
      return fail(res, 400, "A subscriber username and valid payment provider are required.");
    }
    const customer = await resolveSubscriber(username);
    if (!customer || !customer.username || !customer.plan_name) return fail(res, 404, "Subscriber account not found.");
    const amount = getBillAmount(customer);
    if (!Number.isFinite(amount) || amount <= 0) return fail(res, 400, "The current monthly bill is not configured correctly.");
    const { providers, verificationMethod } = await getPaymentSettings();
    if (!providers[provider]?.enabled) return fail(res, 409, "This payment provider is not configured. Please choose another provider.");
    const paymentSessionId = crypto.randomBytes(32).toString("hex");
    const expiresAt = Date.now() + SESSION_TTL_MS;
    await db.query(
      "INSERT INTO public_payment_sessions(session_id,username,provider,amount,expires_at) VALUES($1,$2,$3,$4,to_timestamp($5 / 1000.0))",
      [paymentSessionId, String(customer.username), provider, amount, expiresAt]
    );
    await db.query("DELETE FROM public_payment_sessions WHERE expires_at <= NOW()");
    const providerNames = { bkash: "bKash", nagad: "Nagad", rocket: "Rocket", upay: "Upay" };
    return res.set("Cache-Control", "no-store, max-age=0").status(201).json({
      success: true,
      paymentSessionId,
      expiresAt: new Date(expiresAt).toISOString(),
      expiresInSeconds: Math.floor(SESSION_TTL_MS / 1000),
      provider,
      providerName: providerNames[provider],
      reference: String(customer.username),
      amount,
      receivingNumber: providers[provider].number,
      verificationMethod,
      instructions: {
        title: providerNames[provider] + " payment",
        primaryAction: "Send Money",
        note: "Send the exact bill amount and enter the transaction ID from the payment confirmation."
      }
    });
  } catch (error) {
    console.error("[Public Payment Session]", error?.message || error);
    return fail(res, 503, "Unable to start a payment session. Please try again.");
  }
}
async function confirmPayment(req, res) {
  if (!limited(req, "pppoe-payment-confirm", 6)) return fail(res, 429, "Too many payment confirmation attempts. Please try again later.");
  const serviceType = clean(req.body?.service_type || req.body?.serviceType, 20).toLowerCase();
  // Hotspot checkout has no PPPoE session row: its existing verifier checks the
  // server-side package metadata/price and atomically claims the incoming SMS transaction.
  if (serviceType === "hotspot") {
    const mac = clean(req.body?.mac || req.body?.device_mac || req.body?.macAddress, 80);
    const profileId = clean(req.body?.profile_id || req.body?.profileId || req.body?.package_id || req.body?.packageId, 120);
    const amount = Number(req.body?.amount);
    const provider = clean(req.body?.paymentMethod || req.body?.gateway, 20).toLowerCase();
    if (!mac || !profileId || !Number.isFinite(amount) || amount <= 0 || !["bkash", "nagad", "rocket", "upay"].includes(provider)) {
      return fail(res, 400, "A Hotspot MAC, package, amount, and payment provider are required.");
    }
    req.body = { ...req.body, service_type: "hotspot", mac, username: mac, password: mac, profile_id: profileId, amount, paymentMethod: provider };
    return payments.verifyTrx(req, res);
  }
  const paymentSessionId = clean(req.body?.paymentSessionId, 128);
  const trxId = clean(req.body?.transactionId || req.body?.trxId || req.body?.trx_id, 80).toUpperCase();
  const senderPhoneNumber = normalizePhone(req.body?.senderPhoneNumber || req.body?.phoneNumber || req.body?.senderPhone || "");
  if (!paymentSessionId) return fail(res, 400, "A valid payment session is required.");
  let sessionResult;
  try {
    sessionResult = await db.query(
      "SELECT username,provider,amount,expires_at FROM public_payment_sessions WHERE session_id=$1 LIMIT 1",
      [paymentSessionId]
    );
  } catch (error) {
    console.error("[Public Payment Session Lookup]", error?.message || error);
    return fail(res, 503, "Payment verification is temporarily unavailable.");
  }
  const session = sessionResult.rows[0];
  if (!session) return fail(res, 410, "Payment session is invalid or has expired. Start a new payment session.");
  if (new Date(session.expires_at).getTime() <= Date.now()) {
    await db.query("DELETE FROM public_payment_sessions WHERE session_id=$1", [paymentSessionId]).catch(() => {});
    return fail(res, 410, "Payment session has expired. Start a new payment session.");
  }
  try {
    const settings = await getPaymentSettings();
    let verifiedTrxId = trxId;
    if (settings.verificationMethod === "senderPhoneNumber") {
      if (!senderPhoneNumber || senderPhoneNumber.length < 10 || senderPhoneNumber.length > 13) {
        return fail(res, 400, "Enter the phone number you used to send the payment.");
      }
      const matches = await db.query(
        `SELECT trx_id,reference_user FROM transactions
          WHERE channel=$1
            AND REGEXP_REPLACE(COALESCE(sender_phone,''),'[^0-9]','','g') IN
                ($2, CASE WHEN LEFT($2,1)='0' THEN '880'||SUBSTRING($2 FROM 2) ELSE $2 END)
            AND ROUND(amount::numeric,2)=ROUND($3::numeric,2)
            AND LOWER(TRIM(status))='unmatched'
            AND COALESCE(used,FALSE)=FALSE
            AND created_at >= NOW() - INTERVAL '30 minutes'
          ORDER BY created_at DESC
          LIMIT 2`,
        [String(session.provider).toLowerCase(), senderPhoneNumber, Number(session.amount)]
      );
      if (!matches.rows.length) {
        return fail(res, 404, "No matching incoming SMS was found for this phone number and amount yet. Wait for the SMS forwarder, then retry.");
      }
      if (matches.rows.length > 1) {
        return fail(res, 409, "More than one payment matches this phone number and amount. Please switch to TrxID verification or contact support.");
      }
      // Strict reference: the phone+amount matched SMS must carry this
      // subscriber's username as its Send Money Reference. A phone match
      // alone never renews — the payment stays unmatched for manual verification.
      const phoneReference = String(matches.rows[0].reference_user || "").trim().toLowerCase();
      if (!phoneReference) {
        return fail(res, 400, "This payment has no Username / Customer ID in the Send Money Reference. Enter your Username / Customer ID as the Reference when you Send Money, then retry — or contact support for manual verification.");
      }
      if (phoneReference !== String(session.username || "").trim().toLowerCase()) {
        return fail(res, 409, "This payment's Reference belongs to another account.");
      }
      verifiedTrxId = clean(matches.rows[0].trx_id, 80).toUpperCase();
    } else if (!verifiedTrxId || verifiedTrxId.length < 4) {
      return fail(res, 400, "Enter a valid payment Transaction ID (TrxID).");
    }

    // Keep the session available for retries after a not-yet-received or mismatched SMS.
    // The transaction itself is claimed atomically by manualMatch before provisioning.
    req.body = {
      ...req.body,
      username: session.username,
      amount: Number(session.amount),
      paymentMethod: session.provider,
      trxId: verifiedTrxId,
      service_type: "pppoe"
    };
    const response = await verifyRenewal(req, res);
    // verifyRenewal writes the HTTP response; delete the session only after successful provisioning.
    if (res.statusCode >= 200 && res.statusCode < 300) {
      await db.query("DELETE FROM public_payment_sessions WHERE session_id=$1", [paymentSessionId]).catch(() => {});
    }
    return response;
  } catch (error) {
    console.error("[Public Payment Confirmation]", error?.message || error);
    return fail(res, 503, "Payment verification is temporarily unavailable.");
  }
}
async function verifyRenewal(req, res) {
  if (!limited(req, "pppoe-renewal", 6)) return fail(res, 429, "Too many attempts. Please try again in one minute.");
  try {
    const identifier = clean(req.body?.username || req.body?.identifier);
    const trxId = clean(req.body?.trxId || req.body?.trx_id, 80).toUpperCase();
    const method = clean(req.body?.paymentMethod || req.body?.gateway, 20).toLowerCase();
    const submittedAmount = Number(req.body?.amount);
    if (!identifier || !trxId || !["bkash", "nagad", "rocket", "upay"].includes(method)) {
      return fail(res, 400, "Subscriber ID, TrxID, and a valid MFS provider are required.");
    }
    const customer = await resolveSubscriber(identifier);
    if (!customer || !customer.username || !customer.plan_name) return fail(res, 404, "Subscriber account not found.");
    const expected = getBillAmount(customer);
    if (!Number.isFinite(expected) || expected <= 0 || Math.round(submittedAmount * 100) !== Math.round(expected * 100)) {
      return fail(res, 400, "The submitted bill amount does not match the current monthly bill.");
    }
    const trx = await db.query("SELECT trx_id,amount,channel,status,used,service_type,reference_user,matched_username,sender_phone FROM transactions WHERE UPPER(TRIM(trx_id))=$1 AND (service_type='pppoe' OR service_type IS NULL) LIMIT 1", [trxId]);
    if (!trx.rows.length) return fail(res, 404, "Transaction ID has not been received yet. Please retry after your payment notification has been processed.");
    const row = trx.rows[0];
    if (row.service_type && String(row.service_type).toLowerCase() !== "pppoe") return fail(res, 409, "This transaction belongs to a different service type.");
    if (String(row.channel || "").toLowerCase() !== method) return fail(res, 400, "The selected payment provider does not match this transaction.");
    if (Math.round(Number(row.amount) * 100) !== Math.round(expected * 100)) return fail(res, 400, "The transaction amount does not match your bill.");
    if (String(row.status || "").toLowerCase() !== "unmatched" || row.used === true) return fail(res, 409, "This transaction ID has already been used or is not available for verification.");
    // Strict reference: the transaction must carry this subscriber's
    // username or numeric customer id as its Send Money Reference.
    // Missing/wrong reference rejects here — manualMatch is never called
    // and the transaction stays unmatched for admin manual matching.
    const reference = String(row.reference_user || "").trim().toLowerCase();
    if (!reference) return fail(res, 400, "This payment has no Username / Customer ID in the Send Money Reference. Enter your Username / Customer ID as the Reference when you Send Money, then retry — or contact support for manual verification.");
    const referenceMatches = [String(customer.username || "").trim().toLowerCase(), customer.id === undefined || customer.id === null ? "" : String(customer.id)].some(value => value !== "" && value === reference);
    if (!referenceMatches) return fail(res, 409, "This payment's Reference belongs to another account.");
    req.body = { ...req.body, trxId, service_type: "pppoe", username: customer.username };
    return payments.manualMatch(req, res);
  } catch (error) {
    console.error("[Public PPPoE Renewal]", error?.message || error);
    return fail(res, 503, "Payment verification or renewal could not be completed. Please retry with your transaction ID.");
  }
}
module.exports = { checkSubscriber, verifyRenewal, paymentSettings, createPaymentSession, confirmPayment };

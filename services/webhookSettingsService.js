"use strict";
const crypto = require("crypto");
const db = require("../db");
const tenantContext = require("./tenantContext");
const appSettings = require("./appSettings");
const { encryptEmailSecret, decryptEmailSecret, maskEmailSecret } = require("./emailService");

const readyByTenant = new Set();
const DEFAULTS = {
  senders: { bkash: ["bkash", "16247"], nagad: ["nagad", "16167"], rocket: ["rocket", "16216", "dbbl"], upay: ["upay", "16268"] },
  recipients: { bkash: "", nagad: "", rocket: "", upay: "" }
};

function parseIds(value, fallback) {
  if (Array.isArray(value)) return value;
  try {
    const v = JSON.parse(String(value || ""));
    if (Array.isArray(v)) return v;
  } catch (_) {}
  return fallback;
}
function splitIds(value) {
  return [...new Set(String(value || "").split(/[,\n;]/).map((x) => x.trim()).filter(Boolean).map((x) => x.slice(0, 80)))].slice(0, 20);
}
function cleanNumber(value) {
  const v = String(value || "").trim();
  if (v && !/^(?:\+?\d[\d\s-]{6,18}\d)$/.test(v)) throw new Error("Enter a valid receiving number or leave it blank.");
  return v.slice(0, 20);
}
function encryptForStorage(secret) {
  const raw = String(secret || "").trim();
  if (!raw) return "";
  try {
    return encryptEmailSecret(raw);
  } catch (err) {
    if (String(process.env.NODE_ENV || "").toLowerCase() === "production") throw err;
    return raw;
  }
}
function decryptFromStorage(stored) {
  const raw = String(stored || "").trim();
  if (!raw) return "";
  return decryptEmailSecret(raw);
}

async function ensure() {
  const tenantId = tenantContext.getCurrentTenantId();
  if (readyByTenant.has(tenantId)) return;
  if (tenantId === 1) {
    const legacySecretVal = await appSettings.getSetting("personal_payment_webhook_secret", 1).catch(() => "");
    const legacySecret = decryptFromStorage(legacySecretVal || "");
    const secret = legacySecret || crypto.randomBytes(32).toString("hex");
    const storedSecret = encryptForStorage(secret);
    await db.query(
      "INSERT INTO webhook_settings(id, tenant_id, secret_key, sender_ids, recipient_numbers) VALUES(1, 1, $1, $2::jsonb, $3::jsonb) ON CONFLICT (tenant_id) DO NOTHING",
      [storedSecret, JSON.stringify(DEFAULTS.senders), JSON.stringify(DEFAULTS.recipients)]
    );
  } else {
    const existing = await db.query("SELECT id FROM webhook_settings WHERE tenant_id = $1 LIMIT 1", [tenantId]);
    if (!existing.rows?.length) {
      const secret = crypto.randomBytes(32).toString("hex");
      const storedSecret = encryptForStorage(secret);
      await db.query(
        "INSERT INTO webhook_settings(id, tenant_id, secret_key, sender_ids, recipient_numbers) VALUES($1::smallint, $1::integer, $2, $3::jsonb, $4::jsonb) ON CONFLICT (tenant_id) DO NOTHING",
        [tenantId, storedSecret, JSON.stringify(DEFAULTS.senders), JSON.stringify(DEFAULTS.recipients)]
      );
    }
  }
  readyByTenant.add(tenantId);
}

async function get() {
  const tenantId = tenantContext.getCurrentTenantId();
  await ensure();
  const r = await db.query(
    "SELECT secret_key, sender_ids, recipient_numbers, updated_at FROM webhook_settings WHERE tenant_id = $1 LIMIT 1",
    [tenantId]
  );
  const row = r.rows?.[0] || { secret_key: "", sender_ids: {}, recipient_numbers: {}, updated_at: null };
  const secret = decryptFromStorage(row.secret_key);
  return {
    secret,
    secretConfigured: Boolean(secret),
    secretMasked: secret ? maskEmailSecret(secret) : null,
    senders: Object.fromEntries(["bkash", "nagad", "rocket", "upay"].map((k) => [k, parseIds(row.sender_ids?.[k], DEFAULTS.senders[k])])),
    recipients: Object.fromEntries(["bkash", "nagad", "rocket", "upay"].map((k) => [k, String(row.recipient_numbers?.[k] || "")])),
    updatedAt: row.updated_at
  };
}

function sanitize(s) {
  if (!s) return s;
  const { secret: _hidden, ...rest } = s;
  return rest;
}

async function save(input, actor) {
  const tenantId = tenantContext.getCurrentTenantId();
  await ensure();
  const current = await get();
  const senders = {};
  const recipients = {};
  for (const k of ["bkash", "nagad", "rocket", "upay"]) {
    const ids = splitIds(input?.senders?.[k]);
    if (!ids.length) throw new Error("At least one sender identifier is required for " + k + ".");
    senders[k] = ids;
    recipients[k] = cleanNumber(input?.recipients?.[k]);
  }
  const storedSecret = encryptForStorage(current.secret);
  await db.query(
    `INSERT INTO webhook_settings(id, tenant_id, secret_key, sender_ids, recipient_numbers, updated_at, updated_by)
     VALUES($1::smallint, $1::integer, $2, $3::jsonb, $4::jsonb, NOW(), $5)
     ON CONFLICT (tenant_id) DO UPDATE
     SET secret_key = EXCLUDED.secret_key,
         sender_ids = EXCLUDED.sender_ids,
         recipient_numbers = EXCLUDED.recipient_numbers,
         updated_at = NOW(),
         updated_by = EXCLUDED.updated_by`,
    [tenantId, storedSecret, JSON.stringify(senders), JSON.stringify(recipients), String(actor || "admin").slice(0, 160)]
  );
  await syncLegacy(storedSecret, recipients, tenantId);
  return get();
}

async function regenerate(actor) {
  const tenantId = tenantContext.getCurrentTenantId();
  await ensure();
  const secret = crypto.randomBytes(32).toString("hex");
  const storedSecret = encryptForStorage(secret);
  await db.query(
    "UPDATE webhook_settings SET secret_key = $1, updated_at = NOW(), updated_by = $2 WHERE tenant_id = $3",
    [storedSecret, String(actor || "admin").slice(0, 160), tenantId]
  );
  const s = await get();
  await syncLegacy(storedSecret, s.recipients, tenantId);
  return secret;
}

async function syncLegacy(storedSecret, recipients, tenantId = tenantContext.getCurrentTenantId()) {
  const vals = {
    personal_payment_webhook_secret: storedSecret,
    mfs_bkash_number: recipients.bkash,
    mfs_nagad_number: recipients.nagad,
    mfs_rocket_number: recipients.rocket,
    mfs_upay_number: recipients.upay
  };
  for (const [key, value] of Object.entries(vals)) {
    await appSettings.upsertSetting(key, String(value || ""), tenantId);
  }
}

module.exports = { ensure, get, sanitize, save, regenerate, encryptForStorage, decryptFromStorage };

"use strict";
const db = require("../db");
const tenantContext = require("./tenantContext");

const STALE_MS = 48 * 60 * 60 * 1000;
const EXPORT_LIMIT = 5000;
// Explicit allowlists — passwords/NID/media/raw SMS/secrets never exported.
const CUSTOMER_COLS = "id, full_name, phone, username, package_name, profile, monthly_bill, status, connection_date, installation_address, onu_mac, created_at";
const PAYMENT_COLS = "id, channel, trx_id, sender_phone, amount, status, matched_username, created_at";
const SECRET_KEY_RE = /(password|secret|token|key|credential|nid)/i;

async function recordRun({ tenantId = tenantContext.getCurrentTenantId(), kind = "router", status = "success", sizeBytes = 0, detail = "", query = db.query.bind(db) } = {}) {
  const res = await query(
    `INSERT INTO system_backup_runs (tenant_id, kind, status, size_bytes, detail, created_at)
     VALUES ($1,$2,$3,$4,$5,NOW()) RETURNING id, kind, status, size_bytes, created_at`,
    [Number(tenantId) || 1, kind === "database" ? "database" : "router", status === "failed" ? "failed" : "success",
     Math.max(0, Number(sizeBytes) || 0), String(detail || "").slice(0, 500)]
  );
  return res.rows?.[0] || null;
}

function summarizeRuns(rows, now = Date.now()) {
  const out = {};
  for (const kind of ["router", "database"]) {
    const runs = (rows || []).filter((r) => r.kind === kind);
    const lastSuccess = runs.find((r) => r.status === "success") || null;
    const ageMs = lastSuccess ? now - new Date(lastSuccess.created_at).getTime() : null;
    out[kind] = {
      lastRun: runs[0] || null,
      lastSuccess,
      ageHours: ageMs === null ? null : Math.round((ageMs / 3600000) * 10) / 10,
      stale: ageMs === null || ageMs > STALE_MS,
      noRunsRecorded: runs.length === 0
    };
  }
  out.staleAlert = out.router.stale || out.database.stale;
  return out;
}

async function getBackupStatus({ query = db.query.bind(db), tenantId = tenantContext.getCurrentTenantId(), now = Date.now() } = {}) {
  const res = await query(
    `SELECT id, kind, status, size_bytes, detail, created_at FROM system_backup_runs
      WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50`,
    [Number(tenantId) || 1]
  );
  return summarizeRuns(res.rows || [], now);
}

function stripSecrets(obj) {
  if (Array.isArray(obj)) return obj.map(stripSecrets);
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) if (!SECRET_KEY_RE.test(k)) out[k] = stripSecrets(v);
    return out;
  }
  return obj;
}

async function buildTenantExport({ query = db.query.bind(db), tenantId = tenantContext.getCurrentTenantId() } = {}) {
  const tid = Number(tenantId) || 1;
  const [customers, payments, settings] = await Promise.all([
    query(`SELECT ${CUSTOMER_COLS} FROM customers WHERE tenant_id = $1 ORDER BY id LIMIT $2`, [tid, EXPORT_LIMIT]),
    query(`SELECT ${PAYMENT_COLS} FROM transactions WHERE tenant_id = $1 ORDER BY id DESC LIMIT $2`, [tid, EXPORT_LIMIT]),
    query(`SELECT key, value FROM tenant_settings WHERE tenant_id = $1 ORDER BY key LIMIT 500`, [tid])
      .catch(() => ({ rows: [] }))
  ]);
  const settingsObj = {};
  for (const r of settings.rows || []) if (!SECRET_KEY_RE.test(String(r.key))) settingsObj[r.key] = r.value;
  return stripSecrets({
    exportedAt: new Date().toISOString(),
    tenantId: tid,
    limits: { customers: EXPORT_LIMIT, payments: EXPORT_LIMIT },
    customers: customers.rows || [],
    payments: payments.rows || [],
    settings: settingsObj
  });
}

module.exports = { recordRun, summarizeRuns, getBackupStatus, buildTenantExport, stripSecrets, STALE_MS, CUSTOMER_COLS, PAYMENT_COLS };

"use strict";

const crypto = require("node:crypto");
const db = require("../db");
const appSettings = require("./appSettings");
const tenantContext = require("./tenantContext");
const { encryptEmailSecret, decryptEmailSecret } = require("./emailService");

const DEFAULT_RETENTION_DAYS = 30;

function encryptBackupContent(plaintext) {
  return encryptEmailSecret(String(plaintext || ""));
}

function decryptBackupContent(stored) {
  return decryptEmailSecret(String(stored || ""));
}

function sha256(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function escapeRscValue(value) {
  const s = String(value ?? "");
  if (!s) return '""';
  if (/^[a-zA-Z0-9._:/-]+$/.test(s)) return s;
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function formatStructuredRsc(router, sections, companyName) {
  const lines = [
    `# ${companyName ? companyName + " " : ""}Automated MikroTik Configuration Snapshot (.rsc)`,
    `# Router: ${router.router_name || router.identity || router.host} (${router.host}:${router.api_port})`,
    `# Exported At (UTC): ${new Date().toISOString()}`,
    `# Mode: RouterOS API structured export`,
    ""
  ];
  for (const [cmd, rows] of sections) {
    if (!Array.isArray(rows) || !rows.length) continue;
    lines.push(cmd);
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const attrs = Object.entries(row)
        .filter(([k, v]) => !k.startsWith(".") && v !== undefined && v !== null && String(v) !== "" && !["dynamic", "invalid", "running", "bytes", "packets"].includes(k))
        .map(([k, v]) => `${k}=${escapeRscValue(v)}`);
      if (attrs.length) lines.push(`add ${attrs.join(" ")}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function safeWrite(runtime, cmd, params = []) {
  try {
    const rows = await runtime.write(cmd, params);
    return Array.isArray(rows) ? rows : [];
  } catch (_) {
    return [];
  }
}

/**
 * Capture a RouterOS .rsc configuration export from a live runtime.
 * First attempts native `/export file=<tmp>` + `/file/print` contents read + cleanup.
 * Falls back to a structured RouterOS API `.rsc` snapshot if `/file/print` returns empty/truncated.
 */
async function exportRouterConfig(runtime, router, companyName) {
  const tmpName = `faz-cfg-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  let rscContent = "";
  let fileId = null;

  try {
    await runtime.write("/export", [`=file=${tmpName}`]);
    await new Promise((r) => setTimeout(r, 800));
    const files = await safeWrite(runtime, "/file/print", [`?name=${tmpName}.rsc`]);
    const match = files[0];
    if (match) {
      fileId = match[".id"] || null;
      if (match.contents && String(match.contents).trim().length > 20) {
        rscContent = String(match.contents);
      }
    }
  } catch (_) {
    // Fall through to structured export below.
  } finally {
    if (fileId) {
      try { await runtime.write("/file/remove", [`=.id=${fileId}`]); } catch (_) {}
    }
  }

  if (!rscContent) {
    const sections = [
      ["/system identity", await safeWrite(runtime, "/system/identity/print")],
      ["/interface bridge", await safeWrite(runtime, "/interface/bridge/print")],
      ["/interface bridge port", await safeWrite(runtime, "/interface/bridge/port/print")],
      ["/interface vlan", await safeWrite(runtime, "/interface/vlan/print")],
      ["/ip pool", await safeWrite(runtime, "/ip/pool/print")],
      ["/ip address", await safeWrite(runtime, "/ip/address/print")],
      ["/ip route", await safeWrite(runtime, "/ip/route/print")],
      ["/ppp profile", await safeWrite(runtime, "/ppp/profile/print")],
      ["/interface pppoe-server server", await safeWrite(runtime, "/interface/pppoe-server/server/print")],
      ["/ip hotspot profile", await safeWrite(runtime, "/ip/hotspot/profile/print")],
      ["/ip hotspot", await safeWrite(runtime, "/ip/hotspot/print")],
      ["/ip dhcp-server", await safeWrite(runtime, "/ip/dhcp-server/print")],
      ["/ip firewall nat", await safeWrite(runtime, "/ip/firewall/nat/print")]
    ];
    rscContent = formatStructuredRsc(router, sections, companyName);
  }

  return rscContent;
}

async function createRouterBackup({
  router,
  runtime,
  backupType = "manual",
  createdBy = "system",
  companyName = "",
  // P2-27: explicit tenant binding. The service no longer relies solely on
  // ALS rewriting — a future unscoped caller can no longer misattribute an
  // insert to tenant 1 (the column default) or read another tenant's rows.
  tenantId = tenantContext.getCurrentTenantId(),
  query = db.query.bind(db),
  exportFn = exportRouterConfig
} = {}) {
  const type = backupType === "scheduled" ? "scheduled" : "manual";
  const tid = Number(tenantId) || 1;
  try {
    const rscText = await exportFn(runtime, router, companyName);
    if (!rscText || !String(rscText).trim()) {
      throw new Error("RouterOS returned an empty configuration export.");
    }
    const hash = sha256(rscText);
    const sizeBytes = Buffer.byteLength(rscText, "utf8");

    if (type === "scheduled") {
      const latest = await query(
        `SELECT id, sha256_hash FROM router_config_backups
          WHERE router_device_id = $1 AND tenant_id = $2 AND status = 'success'
          ORDER BY created_at DESC LIMIT 1`,
        [router.id, tid]
      );
      if (latest.rows?.[0]?.sha256_hash === hash) {
        return { skipped: true, reason: "unchanged", sha256Hash: hash, sizeBytes };
      }
    }

    // P0-7: previous success for config-history diff (best-effort).
    let prevText = "", prevHash = null;
    try {
      const prev = await query(
        `SELECT sha256_hash, encrypted_content FROM router_config_backups
          WHERE router_device_id = $1 AND tenant_id = $2 AND status = 'success'
          ORDER BY created_at DESC, id DESC LIMIT 1`, [router.id, tid]);
      if (prev.rows?.[0]?.encrypted_content) {
        prevHash = prev.rows[0].sha256_hash || null;
        prevText = decryptBackupContent(prev.rows[0].encrypted_content);
      }
    } catch (_) {}
    const encrypted = encryptBackupContent(rscText);
    const ins = await query(
      `INSERT INTO router_config_backups
         (tenant_id, router_device_id, router_name, backup_type, format, size_bytes, sha256_hash, encrypted_content, status, created_by, created_at)
       VALUES ($1, $2, $3, $4, 'rsc', $5, $6, $7, 'success', $8, NOW())
       RETURNING id, router_device_id, router_name, backup_type, format, size_bytes, sha256_hash, status, created_by, created_at`,
      [tid, router.id, router.router_name || router.host || `Router #${router.id}`, type, sizeBytes, hash, encrypted, String(createdBy || "system").slice(0, 120)]
    );
    try {
      await require("./routerConfigHistoryService").recordHistory({
        tenantId: tid, deviceId: router.id, backupId: ins.rows[0]?.id || null,
        prevText, prevHash, nextText: rscText, query });
      await require("./backupStatusService").recordRun({
        tenantId: tid, kind: "router", status: "success", sizeBytes,
        detail: `Router ${router.router_name || router.id} ${type} backup`, query });
    } catch (_) { /* history/status must never fail a backup */ }
    return { skipped: false, backup: ins.rows[0] };
  } catch (err) {
    const message = String(err?.message || err).slice(0, 500);
    try {
      await query(
        `INSERT INTO router_config_backups
           (tenant_id, router_device_id, router_name, backup_type, format, size_bytes, status, error_message, created_by, created_at)
         VALUES ($1, $2, $3, $4, 'rsc', 0, 'failed', $5, $6, NOW())`,
        [tid, router.id, router.router_name || router.host || `Router #${router.id}`, type, message, String(createdBy || "system").slice(0, 120)]
      );
    } catch (_) {}
    try {
      await require("./backupStatusService").recordRun({
        tenantId: tid, kind: "router", status: "failed", sizeBytes: 0, detail: message, query });
    } catch (_) {}
    throw err;
  }
}

async function listBackupsForRouter(routerId, { limit = 30, query = db.query.bind(db), tenantId = tenantContext.getCurrentTenantId() } = {}) {
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));
  const tid = Number(tenantId) || 1;
  const res = await query(
    `SELECT id, router_device_id, router_name, backup_type, format, size_bytes, sha256_hash,
            status, error_message, created_by, created_at
       FROM router_config_backups
      WHERE router_device_id = $1 AND tenant_id = $2
      ORDER BY created_at DESC, id DESC
      LIMIT $3`,
    [routerId, tid, safeLimit]
  );
  return res.rows || [];
}

async function getDecryptedBackup(backupId, { query = db.query.bind(db), tenantId = tenantContext.getCurrentTenantId() } = {}) {
  const tid = Number(tenantId) || 1;
  const res = await query(
    `SELECT id, router_device_id, router_name, backup_type, format, size_bytes, sha256_hash,
            encrypted_content, status, created_at
       FROM router_config_backups
      WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [backupId, tid]
  );
  const row = res.rows?.[0];
  if (!row) return null;
  if (row.status !== "success" || !row.encrypted_content) {
    throw new Error("This backup record does not contain a downloadable configuration.");
  }
  const rawDecrypted = decryptBackupContent(row.encrypted_content);
  const content = rawDecrypted.endsWith("\n") ? rawDecrypted : rawDecrypted + "\n";
  const safeName = String(row.router_name || `router-${row.router_device_id}`).replace(/[^a-zA-Z0-9._-]+/g, "_");
  const stamp = new Date(row.created_at || Date.now()).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return {
    id: row.id,
    filename: `${safeName}-${stamp}.rsc`,
    content,
    sizeBytes: Buffer.byteLength(content, "utf8"),
    sha256Hash: row.sha256_hash
  };
}

async function pruneOldBackups({ retentionDays, query = db.query.bind(db), tenantId = tenantContext.getCurrentTenantId() } = {}) {
  const tid = Number(tenantId) || 1;
  let days = Number.parseInt(String(retentionDays || ""), 10);
  if (!Number.isFinite(days) || days < 1) {
    try {
      const settings = await appSettings.getAllSettings();
      days = Number.parseInt(String(settings.router_backup_retention_days || DEFAULT_RETENTION_DAYS), 10);
    } catch (_) {
      days = DEFAULT_RETENTION_DAYS;
    }
  }
  days = Math.min(3650, Math.max(1, Number.isFinite(days) ? days : DEFAULT_RETENTION_DAYS));
  const res = await query(
    `DELETE FROM router_config_backups
      WHERE tenant_id = $2 AND created_at < NOW() - ($1::int * INTERVAL '1 day')
      RETURNING id`,
    [days, tid]
  );
  return { retentionDays: days, deleted: Number(res.rowCount || 0) };
}

module.exports = {
  encryptBackupContent,
  decryptBackupContent,
  exportRouterConfig,
  createRouterBackup,
  listBackupsForRouter,
  getDecryptedBackup,
  pruneOldBackups,
  DEFAULT_RETENTION_DAYS
};

"use strict";

const crypto = require("node:crypto");
const db = require("../db");
const appSettings = require("./appSettings");
const tenantContext = require("./tenantContext");
const routerDeviceService = require("./routerDeviceService");
const { encryptEmailSecret, decryptEmailSecret } = require("./emailService");

const DEFAULT_RETENTION_DAYS = 30;
const BIN_SECRET_PREFIX = "enc:bin:v1:";
const ROUTEROS_BACKUP_MAGICS_LE = new Set([
  0xb1a1ac88, // RouterOS 6.13+ / 7.x AES encrypted .backup (88 ac a1 b1)
  0x7291a8ef, // RouterOS plaintext dont-encrypt=yes .backup (ef a8 91 72)
  0xef91d0ba, // Legacy RC4 encrypted .backup
  0xbad091ef  // Legacy RC4 alternate endian
]);

function requireTenantId(tenantId) {
  const tid = tenantContext.parseValidTenantId(
    tenantId !== undefined ? tenantId : tenantContext.getTenantContext()?.tenantId
  );
  if (!tid) {
    throw Object.assign(new Error("Valid tenant_id is required for router backup operations."), {
      statusCode: 400,
      code: "TENANT_REQUIRED"
    });
  }
  return tid;
}

function encryptBackupContent(plaintext) {
  return encryptEmailSecret(String(plaintext || ""));
}

function decryptBackupContent(stored) {
  return decryptEmailSecret(String(stored || ""));
}

function encryptBackupBuffer(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
  if (!buf.length) return "";
  return BIN_SECRET_PREFIX + encryptEmailSecret(buf.toString("base64"));
}

function decryptBackupBuffer(stored) {
  const text = String(stored || "").trim();
  if (!text) return Buffer.alloc(0);
  const inner = text.startsWith(BIN_SECRET_PREFIX) ? text.slice(BIN_SECRET_PREFIX.length) : text;
  const b64 = decryptEmailSecret(inner);
  return Buffer.from(b64, "base64");
}

function sha256(data) {
  const hash = crypto.createHash("sha256");
  if (Buffer.isBuffer(data)) hash.update(data);
  else hash.update(String(data || ""), "utf8");
  return hash.digest("hex");
}

function escapeRscValue(value) {
  const s = String(value ?? "");
  if (!s) return '""';
  if (/^[a-zA-Z0-9._:/-]+$/.test(s)) return s;
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function isValidRscContent(rscText) {
  const lines = String(rscText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  if (!lines.length) return false;
  return lines.some((l) => /^(\/|add\s+|set\s+|:)/i.test(l));
}

function isValidRouterOsBackupBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) return false;
  const magicLe = buf.readUInt32LE(0);
  const magicBe = buf.readUInt32BE(0);
  return ROUTEROS_BACKUP_MAGICS_LE.has(magicLe) || ROUTEROS_BACKUP_MAGICS_LE.has(magicBe);
}

function formatStructuredRsc(router, sections, companyName) {
  const lines = [
    `# ${companyName ? companyName + " " : ""}Automated MikroTik Configuration Snapshot (.rsc)`,
    `# Router: ${router.router_name || router.identity || router.host} (${router.host}:${router.api_port})`,
    `# Exported At (UTC): ${new Date().toISOString()}`,
    `# Mode: RouterOS API structured export`,
    ""
  ];
  let sectionLines = 0;
  for (const [cmd, rows] of sections) {
    if (!Array.isArray(rows) || !rows.length) continue;
    lines.push(cmd);
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const attrs = Object.entries(row)
        .filter(([k, v]) => !k.startsWith(".") && v !== undefined && v !== null && String(v) !== "" && !["dynamic", "invalid", "running", "bytes", "packets"].includes(k))
        .map(([k, v]) => `${k}=${escapeRscValue(v)}`);
      if (attrs.length) {
        lines.push(`add ${attrs.join(" ")}`);
        sectionLines += 1;
      }
    }
    lines.push("");
  }
  return sectionLines > 0 ? lines.join("\n") : "";
}

async function execRuntimeCommand(runtime, cmd, params = []) {
  if (!runtime) throw new Error("MikroTik runtime is not available.");
  if (typeof runtime._withConnection === "function") {
    return runtime._withConnection("router backup command", async (connection) => {
      const res = await connection.write(cmd, params);
      return Array.isArray(res) ? res : [];
    }, undefined, 30000, 12000);
  }
  if (typeof runtime.write === "function") {
    const res = await runtime.write(cmd, params);
    return Array.isArray(res) ? res : [];
  }
  throw new Error("MikroTik runtime does not expose _withConnection or write.");
}

async function safeExecRuntimeCommand(runtime, cmd, params = []) {
  try {
    return await execRuntimeCommand(runtime, cmd, params);
  } catch (_) {
    return [];
  }
}

async function waitForRouterFile(runtime, fullFileName, { maxWaitMs = 15000, pollIntervalMs = 450 } = {}) {
  const deadline = Date.now() + maxWaitMs;
  let lastSize = -1;
  let stableHits = 0;
  let lastMatch = null;
  while (Date.now() < deadline) {
    const files = await safeExecRuntimeCommand(runtime, "/file/print", [`?name=${fullFileName}`]);
    const match = Array.isArray(files) ? files[0] : null;
    if (match) {
      lastMatch = match;
      const size = Number(match.size || 0);
      if (size > 0) {
        if (size === lastSize) {
          stableHits += 1;
          if (stableHits >= 1) return { id: match[".id"] || null, size, match };
        } else {
          lastSize = size;
          stableHits = 0;
        }
      }
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  if (lastMatch && Number(lastMatch.size || 0) > 0) {
    return { id: lastMatch[".id"] || null, size: Number(lastMatch.size), match: lastMatch };
  }
  return { id: lastMatch?.[".id"] || null, size: 0, match: lastMatch };
}

async function removeRouterTempFile(runtime, fileId, fullFileName) {
  try {
    let targetId = fileId;
    if (!targetId && fullFileName) {
      const files = await safeExecRuntimeCommand(runtime, "/file/print", [`?name=${fullFileName}`]);
      targetId = files?.[0]?.[".id"] || null;
    }
    if (targetId) {
      await execRuntimeCommand(runtime, "/file/remove", [`=.id=${targetId}`]);
    }
  } catch (err) {
    console.warn("[ROUTER BACKUP] Temp file cleanup failed:", fullFileName || fileId, err?.message || err);
  }
}

/**
 * Capture a RouterOS .rsc configuration export from a live runtime.
 * 1. Runs `/export file=<tmp>` (with optional `show-sensitive`), polls `/file/print` until stable,
 *    streams exact bytes via lossless raw-Buffer `/file/read`, verifies size, and cleans up temp file in `finally`.
 * 2. Falls back cleanly on RouterOS <7.15 (when `/file/read` is unsupported) to `/file/print contents`
 *    or structured RouterOS API export, NEVER returning an empty comment-only header as success.
 */
async function exportRouterConfig(runtime, router, companyName, {
  showSensitive = false,
  readFileBufferFn = routerDeviceService.readRouterFileBuffer,
  pollOptions = {}
} = {}) {
  const tmpName = `faz-cfg-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const fullFileName = `${tmpName}.rsc`;
  let rscContent = "";
  let fileId = null;

  try {
    const exportParams = [`=file=${tmpName}`];
    if (showSensitive) exportParams.push("=show-sensitive=");
    await execRuntimeCommand(runtime, "/export", exportParams);
    const ready = await waitForRouterFile(runtime, fullFileName, pollOptions);
    fileId = ready.id;

    if (ready.size > 0) {
      try {
        const downloaded = await readFileBufferFn(router, fullFileName, {
          chunkSize: routerDeviceService.DEFAULT_FILE_CHUNK_SIZE,
          maxBytes: routerDeviceService.DEFAULT_MAX_BACKUP_BYTES
        });
        if (downloaded && Buffer.isBuffer(downloaded.buffer) && downloaded.buffer.length > 0) {
          if (ready.size > 0 && downloaded.buffer.length !== ready.size) {
            throw new Error(`Incomplete .rsc download: received ${downloaded.buffer.length} of ${ready.size} bytes.`);
          }
          rscContent = downloaded.buffer.toString("utf8");
        }
      } catch (readErr) {
        if (readErr?.code !== "FILE_READ_UNSUPPORTED") throw readErr;
        // RouterOS <7.15 fallback: small exports (<4KB) may be present in /file/print contents.
        if (ready.match?.contents && isValidRscContent(ready.match.contents)) {
          rscContent = String(ready.match.contents);
        }
      }
    } else if (ready.match?.contents && isValidRscContent(ready.match.contents)) {
      rscContent = String(ready.match.contents);
    }
  } catch (err) {
    if (err?.code === "FILE_TOO_LARGE") throw err;
    // Fall through to structured export below only when native export/read is unavailable.
  } finally {
    await removeRouterTempFile(runtime, fileId, fullFileName);
  }

  if (!isValidRscContent(rscContent)) {
    const sections = [
      ["/system identity", await safeExecRuntimeCommand(runtime, "/system/identity/print")],
      ["/interface bridge", await safeExecRuntimeCommand(runtime, "/interface/bridge/print")],
      ["/interface bridge port", await safeExecRuntimeCommand(runtime, "/interface/bridge/port/print")],
      ["/interface vlan", await safeExecRuntimeCommand(runtime, "/interface/vlan/print")],
      ["/interface list", await safeExecRuntimeCommand(runtime, "/interface/list/print")],
      ["/interface list member", await safeExecRuntimeCommand(runtime, "/interface/list/member/print")],
      ["/ip pool", await safeExecRuntimeCommand(runtime, "/ip/pool/print")],
      ["/ip address", await safeExecRuntimeCommand(runtime, "/ip/address/print")],
      ["/ip route", await safeExecRuntimeCommand(runtime, "/ip/route/print")],
      ["/ip dhcp-server network", await safeExecRuntimeCommand(runtime, "/ip/dhcp-server/network/print")],
      ["/ip dhcp-server", await safeExecRuntimeCommand(runtime, "/ip/dhcp-server/print")],
      ["/ppp profile", await safeExecRuntimeCommand(runtime, "/ppp/profile/print")],
      ["/interface pppoe-server server", await safeExecRuntimeCommand(runtime, "/interface/pppoe-server/server/print")],
      ["/ip hotspot profile", await safeExecRuntimeCommand(runtime, "/ip/hotspot/profile/print")],
      ["/ip hotspot", await safeExecRuntimeCommand(runtime, "/ip/hotspot/print")],
      ["/ip hotspot walled-garden", await safeExecRuntimeCommand(runtime, "/ip/hotspot/walled-garden/print")],
      ["/ip firewall nat", await safeExecRuntimeCommand(runtime, "/ip/firewall/nat/print")],
      ["/ip firewall mangle", await safeExecRuntimeCommand(runtime, "/ip/firewall/mangle/print")]
    ];
    rscContent = formatStructuredRsc(router, sections, companyName);
  }

  if (!isValidRscContent(rscContent)) {
    throw new Error("RouterOS returned an empty configuration export (no valid RouterOS commands found).");
  }
  return rscContent;
}

/**
 * Capture a lossless binary RouterOS `.backup` file via `/system/backup/save` + raw-Buffer `/file/read`.
 * Always removes the temporary `.backup` file from router flash in `finally`.
 */
async function exportRouterBinaryBackup(runtime, router, {
  backupPassword = "",
  dontEncrypt = false,
  readFileBufferFn = routerDeviceService.readRouterFileBuffer,
  pollOptions = {}
} = {}) {
  const tmpName = `faz-bin-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const fullFileName = `${tmpName}.backup`;
  let fileId = null;

  try {
    const params = [`=name=${tmpName}`];
    const cleanPass = String(backupPassword || "").trim();
    if (cleanPass) {
      params.push(`=password=${cleanPass}`);
    } else if (dontEncrypt) {
      params.push("=dont-encrypt=yes");
    }
    await execRuntimeCommand(runtime, "/system/backup/save", params);
    const ready = await waitForRouterFile(runtime, fullFileName, pollOptions);
    fileId = ready.id;
    if (!ready.size || ready.size < 32) {
      throw new Error("MikroTik did not generate a readable .backup file on router flash.");
    }

    let downloaded;
    try {
      downloaded = await readFileBufferFn(router, fullFileName, {
        chunkSize: routerDeviceService.DEFAULT_FILE_CHUNK_SIZE,
        maxBytes: routerDeviceService.DEFAULT_MAX_BACKUP_BYTES
      });
    } catch (readErr) {
      if (readErr?.code === "FILE_READ_UNSUPPORTED") {
        throw Object.assign(
          new Error("Binary .backup download over Native API requires RouterOS 7.15+ (/file/read command). Use Script (.rsc) format on older RouterOS versions."),
          { statusCode: 422, code: "FILE_READ_UNSUPPORTED" }
        );
      }
      throw readErr;
    }

    const buffer = downloaded?.buffer;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error("RouterOS returned an empty binary .backup payload.");
    }
    if (ready.size > 0 && buffer.length !== ready.size) {
      throw new Error(`Incomplete .backup download: received ${buffer.length} of ${ready.size} bytes.`);
    }
    if (!isValidRouterOsBackupBuffer(buffer)) {
      throw new Error("Downloaded .backup failed MikroTik binary magic header verification (aborted to prevent saving a corrupted backup).");
    }

    return {
      buffer,
      sizeBytes: buffer.length,
      magicHex: buffer.subarray(0, 4).toString("hex"),
      encryptedOnRouter: !dontEncrypt || Boolean(cleanPass)
    };
  } finally {
    await removeRouterTempFile(runtime, fileId, fullFileName);
  }
}

async function createSingleRouterBackup({
  router,
  runtime,
  backupType = "manual",
  format = "rsc",
  createdBy = "system",
  companyName = "",
  showSensitive = false,
  backupPassword = "",
  dontEncrypt = false,
  tenantId,
  query = db.query.bind(db),
  exportFn = exportRouterConfig,
  exportBinaryFn = exportRouterBinaryBackup,
  readFileBufferFn = routerDeviceService.readRouterFileBuffer
} = {}) {
  const type = backupType === "scheduled" ? "scheduled" : "manual";
  const fmt = format === "backup" ? "backup" : "rsc";
  const tid = requireTenantId(tenantId);

  try {
    let payloadHash = "";
    let sizeBytes = 0;
    let encrypted = "";
    let rscText = "";

    if (fmt === "backup") {
      const bin = await exportBinaryFn(runtime, router, { backupPassword, dontEncrypt, readFileBufferFn });
      const buffer = Buffer.isBuffer(bin) ? bin : bin?.buffer;
      if (!Buffer.isBuffer(buffer) || !buffer.length) {
        throw new Error("RouterOS returned an empty binary .backup file.");
      }
      if (!isValidRouterOsBackupBuffer(buffer)) {
        throw new Error("Binary .backup failed MikroTik magic header verification.");
      }
      payloadHash = sha256(buffer);
      sizeBytes = buffer.length;
      encrypted = encryptBackupBuffer(buffer);
    } else {
      rscText = await exportFn(runtime, router, companyName, { showSensitive, readFileBufferFn });
      if (!isValidRscContent(rscText)) {
        throw new Error("RouterOS returned an empty configuration export.");
      }
      payloadHash = sha256(rscText);
      sizeBytes = Buffer.byteLength(rscText, "utf8");
      encrypted = encryptBackupContent(rscText);
    }

    if (type === "scheduled" && fmt === "rsc") {
      const latest = await query(
        `SELECT id, sha256_hash FROM router_config_backups
          WHERE router_device_id = $1 AND tenant_id = $2 AND format = 'rsc' AND status = 'success'
          ORDER BY created_at DESC LIMIT 1`,
        [router.id, tid]
      );
      if (latest.rows?.[0]?.sha256_hash === payloadHash) {
        return { skipped: true, reason: "unchanged", format: fmt, sha256Hash: payloadHash, sizeBytes };
      }
    }

    // Previous success for config-history diff (text .rsc only; skip binary).
    let prevText = "";
    let prevHash = null;
    if (fmt === "rsc") {
      try {
        const prev = await query(
          `SELECT sha256_hash, encrypted_content FROM router_config_backups
            WHERE router_device_id = $1 AND tenant_id = $2 AND format = 'rsc' AND status = 'success'
            ORDER BY created_at DESC, id DESC LIMIT 1`,
          [router.id, tid]
        );
        if (prev.rows?.[0]?.encrypted_content) {
          prevHash = prev.rows[0].sha256_hash || null;
          prevText = decryptBackupContent(prev.rows[0].encrypted_content);
        }
      } catch (_) {}
    }

    const ins = await query(
      fmt === "rsc"
        ? `INSERT INTO router_config_backups
             (tenant_id, router_device_id, router_name, backup_type, format, size_bytes, sha256_hash, encrypted_content, status, created_by, created_at)
           VALUES ($1, $2, $3, $4, 'rsc', $5, $6, $7, 'success', $8, NOW())
           RETURNING id, router_device_id, router_name, backup_type, format, size_bytes, sha256_hash, status, created_by, created_at`
        : `INSERT INTO router_config_backups
             (tenant_id, router_device_id, router_name, backup_type, format, size_bytes, sha256_hash, encrypted_content, status, created_by, created_at)
           VALUES ($1, $2, $3, $4, 'backup', $5, $6, $7, 'success', $8, NOW())
           RETURNING id, router_device_id, router_name, backup_type, format, size_bytes, sha256_hash, status, created_by, created_at`,
      [tid, router.id, router.router_name || router.host || `Router #${router.id}`, type, sizeBytes, payloadHash, encrypted, String(createdBy || "system").slice(0, 120)]
    );

    try {
      if (fmt === "rsc") {
        await require("./routerConfigHistoryService").recordHistory({
          tenantId: tid,
          deviceId: router.id,
          backupId: ins.rows[0]?.id || null,
          prevText,
          prevHash,
          nextText: rscText,
          query
        });
      }
      await require("./backupStatusService").recordRun({
        tenantId: tid,
        kind: "router",
        status: "success",
        sizeBytes,
        detail: `Router ${router.router_name || router.id} ${type} ${fmt} backup`,
        query
      });
    } catch (_) { /* history/status must never fail a backup */ }

    return { skipped: false, format: fmt, backup: ins.rows[0] };
  } catch (err) {
    const message = String(err?.message || err).slice(0, 500);
    try {
      await query(
        `INSERT INTO router_config_backups
           (tenant_id, router_device_id, router_name, backup_type, format, size_bytes, status, error_message, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, 0, 'failed', $6, $7, NOW())`,
        [tid, router.id, router.router_name || router.host || `Router #${router.id}`, type, fmt, message, String(createdBy || "system").slice(0, 120)]
      );
    } catch (_) {}
    try {
      await require("./backupStatusService").recordRun({
        tenantId: tid,
        kind: "router",
        status: "failed",
        sizeBytes: 0,
        detail: message,
        query
      });
    } catch (_) {}
    throw err;
  }
}

async function createRouterBackup(options = {}) {
  const requestedFormat = String(options.format || "rsc").trim().toLowerCase();
  if (requestedFormat === "both") {
    const tid = requireTenantId(options.tenantId);
    const rscRes = await createSingleRouterBackup({ ...options, tenantId: tid, format: "rsc" });
    let binRes = null;
    let binaryWarning = null;
    try {
      binRes = await createSingleRouterBackup({ ...options, tenantId: tid, format: "backup" });
    } catch (binErr) {
      if (binErr?.code === "FILE_READ_UNSUPPORTED") {
        binaryWarning = binErr.message;
      } else {
        throw binErr;
      }
    }
    const backups = [rscRes?.backup, binRes?.backup].filter(Boolean);
    return {
      skipped: Boolean(rscRes?.skipped && (!binRes || binRes.skipped)),
      format: "both",
      backup: rscRes?.backup || binRes?.backup || null,
      backups,
      rsc: rscRes,
      binary: binRes,
      ...(binaryWarning ? { warning: binaryWarning } : {})
    };
  }
  return createSingleRouterBackup({ ...options, format: requestedFormat === "backup" ? "backup" : "rsc" });
}

async function listBackupsForRouter(routerId, { limit = 30, query = db.query.bind(db), tenantId } = {}) {
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));
  const tid = requireTenantId(tenantId);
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

async function getDecryptedBackup(backupId, { query = db.query.bind(db), tenantId, routerId = null } = {}) {
  const tid = requireTenantId(tenantId);
  const res = await query(
    `SELECT id, router_device_id, router_name, backup_type, format, size_bytes, sha256_hash,
            encrypted_content, status, created_at
       FROM router_config_backups
      WHERE id = $1 AND tenant_id = $2 AND ($3::bigint IS NULL OR router_device_id = $3) LIMIT 1`,
    [backupId, tid, routerId]
  );
  const row = res.rows?.[0];
  if (!row) return null;
  if (row.status !== "success" || !row.encrypted_content) {
    throw new Error("This backup record does not contain a downloadable configuration.");
  }
  const safeName = String(row.router_name || `router-${row.router_device_id}`).replace(/[^a-zA-Z0-9._-]+/g, "_");
  const stamp = new Date(row.created_at || Date.now()).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const isBinary = String(row.format || "").toLowerCase() === "backup" || String(row.encrypted_content).startsWith(BIN_SECRET_PREFIX);

  if (isBinary) {
    const buffer = decryptBackupBuffer(row.encrypted_content);
    return {
      id: row.id,
      format: "backup",
      contentType: "application/octet-stream",
      filename: `${safeName}-${stamp}.backup`,
      content: buffer,
      sizeBytes: buffer.length,
      sha256Hash: row.sha256_hash
    };
  }

  const rawDecrypted = decryptBackupContent(row.encrypted_content);
  const content = rawDecrypted.endsWith("\n") ? rawDecrypted : rawDecrypted + "\n";
  return {
    id: row.id,
    format: "rsc",
    contentType: "text/plain; charset=utf-8",
    filename: `${safeName}-${stamp}.rsc`,
    content,
    sizeBytes: Buffer.byteLength(content, "utf8"),
    sha256Hash: row.sha256_hash
  };
}

async function pruneOldBackups({ retentionDays, query = db.query.bind(db), tenantId } = {}) {
  const tid = requireTenantId(tenantId);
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
  encryptBackupBuffer,
  decryptBackupBuffer,
  isValidRscContent,
  isValidRouterOsBackupBuffer,
  exportRouterConfig,
  exportRouterBinaryBackup,
  createRouterBackup,
  listBackupsForRouter,
  getDecryptedBackup,
  pruneOldBackups,
  DEFAULT_RETENTION_DAYS,
  BIN_SECRET_PREFIX
};

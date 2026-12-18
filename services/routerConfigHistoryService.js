"use strict";
const crypto = require("node:crypto");
const db = require("../db");
const tenantContext = require("./tenantContext");
const { encryptEmailSecret, decryptEmailSecret } = require("./emailService");

const MAX_DIFF_BYTES = 64 * 1024;
const MAX_LCS_LINES = 1500;
const sha256 = (t) => crypto.createHash("sha256").update(String(t || ""), "utf8").digest("hex");

// Line diff: LCS for normal configs, set-based summary for very large ones.
function diffLines(prevText, nextText) {
  const a = String(prevText || "").split("\n");
  const b = String(nextText || "").split("\n");
  let removed = [], added = [];
  if (a.length <= MAX_LCS_LINES && b.length <= MAX_LCS_LINES) {
    const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) removed.push(a[i++]);
      else added.push(b[j++]);
    }
    while (i < a.length) removed.push(a[i++]);
    while (j < b.length) added.push(b[j++]);
  } else {
    const setA = new Set(a), setB = new Set(b);
    removed = a.filter((l) => !setB.has(l)).slice(0, 500);
    added = b.filter((l) => !setA.has(l)).slice(0, 500);
  }
  let text = [`--- previous (${removed.length} lines removed)`, `+++ current (${added.length} lines added)`,
    ...removed.map((l) => "- " + l), ...added.map((l) => "+ " + l)].join("\n");
  if (Buffer.byteLength(text, "utf8") > MAX_DIFF_BYTES) text = text.slice(0, MAX_DIFF_BYTES) + "\n… diff truncated";
  return { addedCount: added.length, removedCount: removed.length, diffText: text };
}

function requireTenantId(tenantId) {
  const tid = tenantContext.parseValidTenantId(
    tenantId !== undefined ? tenantId : tenantContext.getTenantContext()?.tenantId
  );
  if (!tid) {
    throw Object.assign(new Error("Valid tenant_id is required for router config history."), {
      statusCode: 400,
      code: "TENANT_REQUIRED"
    });
  }
  return tid;
}

async function recordHistory({ tenantId, deviceId, backupId = null, prevText = "", prevHash = null, nextText = "", query = db.query.bind(db) } = {}) {
  const tid = requireTenantId(tenantId);
  const hash = sha256(nextText);
  const { addedCount, removedCount, diffText } = diffLines(prevText, nextText);
  const res = await query(
    `INSERT INTO router_config_history
       (tenant_id, device_id, backup_id, hash, prev_hash, size_bytes, added_lines, removed_lines, diff_encrypted, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
     RETURNING id, device_id, backup_id, hash, prev_hash, size_bytes, added_lines, removed_lines, created_at`,
    [tid, deviceId, backupId, hash, prevHash, Buffer.byteLength(String(nextText), "utf8"), addedCount, removedCount, encryptEmailSecret(diffText)]
  );
  return res.rows?.[0] || null;
}

async function listHistory(deviceId, { limit = 30, query = db.query.bind(db), tenantId } = {}) {
  const tid = requireTenantId(tenantId);
  const res = await query(
    `SELECT id, device_id, backup_id, hash, prev_hash, size_bytes, added_lines, removed_lines, created_at
       FROM router_config_history WHERE device_id = $1 AND tenant_id = $2
      ORDER BY created_at DESC, id DESC LIMIT $3`,
    [deviceId, tid, Math.min(100, Math.max(1, Number(limit) || 30))]
  );
  return res.rows || [];
}

async function getHistoryDiff(historyId, { query = db.query.bind(db), tenantId } = {}) {
  const tid = requireTenantId(tenantId);
  const res = await query(
    `SELECT id, device_id, backup_id, hash, prev_hash, size_bytes, added_lines, removed_lines, diff_encrypted, created_at
       FROM router_config_history WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [historyId, tid]
  );
  const row = res.rows?.[0];
  if (!row) return null;
  const { diff_encrypted, ...meta } = row;
  return { ...meta, diff: diff_encrypted ? decryptEmailSecret(diff_encrypted) : "" };
}

module.exports = { sha256, diffLines, recordHistory, listHistory, getHistoryDiff, MAX_DIFF_BYTES };

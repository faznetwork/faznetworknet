"use strict";

const db = require("../db");
const appSettings = require("./appSettings");
const { getCurrentTenantId } = require("./tenantContext");

const DEFAULT_RETENTION_DAYS = 180;
const CLEANUP_BATCH_SIZE = 1000;

function normalizeMac(value) {
  const compact = String(value || "").trim().replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  if (compact.length !== 12) return null;
  return compact.match(/.{2}/g).join(":");
}

function cleanStr(value, max = 120) {
  const v = String(value ?? "").trim();
  return v ? v.slice(0, max) : null;
}

function safeBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.trunc(n);
}

/**
 * Reconcile a full live router session snapshot for one serviceType ('pppoe' | 'hotspot')
 * against active rows in ipdr_session_logs:
 * - Opens new active rows for newly connected sessions
 * - Splits (closes old + opens new) when framed_ip, calling_station_id, or router_session_id changes
 * - Updates last_seen_at + monotonic byte counters on continuing sessions
 * - Closes active rows absent from the fresh full snapshot
 */
async function syncSessionSnapshot({
  serviceType,
  sessions = [],
  nasIp = null,
  routerDeviceId = null,
  now = new Date(),
  query = db.query.bind(db)
} = {}) {
  const type = String(serviceType || "").toLowerCase();
  if (type !== "pppoe" && type !== "hotspot") {
    throw new Error("Unsupported IPDR serviceType: " + serviceType);
  }

  const activeRes = await query(
    `SELECT id, username, customer_id, router_device_id, nas_ip, framed_ip,
            calling_station_id, router_session_id, rx_bytes, tx_bytes, total_bytes
       FROM ipdr_session_logs
      WHERE service_type = $1 AND status = 'active'`,
    [type]
  );

  const openByUser = new Map();
  for (const row of activeRes.rows || []) {
    const key = String(row.username || "").trim().toLowerCase();
    if (!key) continue;
    if (!openByUser.has(key)) openByUser.set(key, []);
    openByUser.get(key).push(row);
  }

  const keptIds = new Set();
  const closedIds = new Set();
  let opened = 0;
  let updated = 0;
  let closed = 0;

  for (const raw of Array.isArray(sessions) ? sessions : []) {
    const username = cleanStr(raw.username, 120);
    if (!username) continue;
    const userKey = username.toLowerCase();
    const customerId = Number.isSafeInteger(Number(raw.customerId)) && Number(raw.customerId) > 0 ? Number(raw.customerId) : null;
    const framedIp = cleanStr(raw.framedIp || raw.ip || raw.address, 64);
    const callingStationId = normalizeMac(raw.callingStationId || raw.mac || raw.macAddress);
    const routerSessionId = cleanStr(raw.routerSessionId || raw.sessionId, 100);
    const rxBytes = safeBytes(raw.rxBytes ?? raw.downloadBytes ?? raw.bytesOut);
    const txBytes = safeBytes(raw.txBytes ?? raw.uploadBytes ?? raw.bytesIn);
    const totalBytes = rxBytes + txBytes;
    const rowNasIp = cleanStr(raw.nasIp || nasIp, 64);
    const rowRouterId = Number.isSafeInteger(Number(raw.routerDeviceId || routerDeviceId)) && Number(raw.routerDeviceId || routerDeviceId) > 0
      ? Number(raw.routerDeviceId || routerDeviceId)
      : null;

    const candidates = openByUser.get(userKey) || [];
    const matching = candidates.find((row) => {
      if (closedIds.has(row.id)) return false;
      const sameIp = (row.framed_ip || null) === (framedIp || null);
      const sameMac = (row.calling_station_id || null) === (callingStationId || null);
      const sameSession = !routerSessionId || !row.router_session_id || row.router_session_id === routerSessionId;
      return sameIp && sameMac && sameSession;
    });

    if (matching) {
      keptIds.add(matching.id);
      await query(
        `UPDATE ipdr_session_logs
            SET last_seen_at = $1,
                rx_bytes = GREATEST(rx_bytes, $2),
                tx_bytes = GREATEST(tx_bytes, $3),
                total_bytes = GREATEST(total_bytes, $4),
                customer_id = COALESCE(customer_id, $5),
                nas_ip = COALESCE($6, nas_ip),
                router_device_id = COALESCE(router_device_id, $7),
                router_session_id = COALESCE(router_session_id, $8)
          WHERE id = $9`,
        [now, rxBytes, txBytes, totalBytes, customerId, rowNasIp, rowRouterId, routerSessionId, matching.id]
      );
      updated += 1;
    } else {
      // Close any stale open row(s) for this user (e.g. IP or MAC changed) before opening new row.
      for (const stale of candidates) {
        if (keptIds.has(stale.id) || closedIds.has(stale.id)) continue;
        await query(
          `UPDATE ipdr_session_logs
              SET status = 'closed', ended_at = $1
            WHERE id = $2 AND status = 'active'`,
          [now, stale.id]
        );
        closedIds.add(stale.id);
        closed += 1;
      }
      await query(
        `INSERT INTO ipdr_session_logs
           (service_type, username, customer_id, router_device_id, nas_ip, framed_ip, calling_station_id,
            router_session_id, started_at, last_seen_at, status, rx_bytes, tx_bytes, total_bytes, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, 'active', $10, $11, $12, $9)`,
        [type, username, customerId, rowRouterId, rowNasIp, framedIp, callingStationId, routerSessionId, now, rxBytes, txBytes, totalBytes]
      );
      opened += 1;
    }
  }

  // Close any active sessions absent from this full router snapshot.
  for (const row of activeRes.rows || []) {
    if (keptIds.has(row.id) || closedIds.has(row.id)) continue;
    await query(
      `UPDATE ipdr_session_logs
          SET status = 'closed', ended_at = $1
        WHERE id = $2 AND status = 'active'`,
      [now, row.id]
    );
    closedIds.add(row.id);
    closed += 1;
  }

  return { serviceType: type, opened, updated, closed };
}

function buildSearchWhere(filters = {}, { tenantId = null } = {}) {
  const where = [];
  const params = [];
  const push = (val) => {
    params.push(val);
    return "$" + params.length;
  };
  const tid = Number(tenantId || filters.tenantId || 0);
  if (tid >= 1) {
    where.push(`l.tenant_id = ${push(tid)}`);
  }

  const serviceType = String(filters.serviceType || filters.service_type || "all").trim().toLowerCase();
  if (serviceType === "pppoe" || serviceType === "hotspot") {
    where.push(`l.service_type = ${push(serviceType)}`);
  }

  const status = String(filters.status || "all").trim().toLowerCase();
  if (status === "active" || status === "closed") {
    where.push(`l.status = ${push(status)}`);
  }

  const username = cleanStr(filters.username, 120);
  if (username) {
    where.push(`LOWER(l.username) LIKE ${push("%" + username.toLowerCase() + "%")}`);
  }

  const ip = cleanStr(filters.ip || filters.framedIp || filters.framed_ip, 64);
  if (ip) {
    where.push(`l.framed_ip ILIKE ${push(ip + "%")}`);
  }

  const rawMac = cleanStr(filters.mac || filters.callingStationId || filters.calling_station_id, 64);
  if (rawMac) {
    const normalized = normalizeMac(rawMac);
    if (normalized) {
      where.push(`l.calling_station_id = ${push(normalized)}`);
    } else {
      where.push(`REPLACE(UPPER(COALESCE(l.calling_station_id, '')), ':', '') LIKE ${push("%" + rawMac.replace(/[^0-9a-fA-F]/g, "").toUpperCase() + "%")}`);
    }
  }

  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(filters.from || "")) ? String(filters.from) : null;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(filters.to || "")) ? String(filters.to) : null;
  if (from) {
    where.push(`l.started_at >= (${push(from)}::date::timestamp AT TIME ZONE 'Asia/Dhaka')`);
  }
  if (to) {
    where.push(`l.started_at < ((${push(to)}::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'Asia/Dhaka')`);
  }

  return { whereSql: where.length ? "WHERE " + where.join(" AND ") : "", params };
}

async function searchIpdrLogs(filters = {}, { query = db.query.bind(db), maxLimit = 500, tenantId = null } = {}) {
  const page = Math.max(1, Number.parseInt(String(filters.page || "1"), 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, Number.parseInt(String(filters.limit || "50"), 10) || 50));
  const offset = (page - 1) * limit;
  const resolvedTenantId = Number(tenantId || filters.tenantId || getCurrentTenantId() || 0);
  const { whereSql, params } = buildSearchWhere(filters, { tenantId: resolvedTenantId });

  const countSql = `SELECT COUNT(*)::int AS total FROM ipdr_session_logs l ${whereSql}`;
  const dataSql = `
    SELECT l.id, l.service_type, l.username, l.customer_id,
           COALESCE(c.full_name, l.username) AS customer_name,
           c.phone AS customer_phone,
           c.package_name,
           l.nas_ip, l.framed_ip, l.calling_station_id, l.router_session_id,
           l.started_at, l.last_seen_at, l.ended_at, l.status,
           l.rx_bytes, l.tx_bytes, l.total_bytes
      FROM ipdr_session_logs l
      LEFT JOIN customers c ON c.id = l.customer_id AND c.tenant_id = l.tenant_id
      ${whereSql}
     ORDER BY l.started_at DESC, l.id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;

  const [countRes, rowsRes] = await Promise.all([
    query(countSql, params),
    query(dataSql, [...params, limit, offset])
  ]);

  const total = Number(countRes.rows?.[0]?.total || 0);
  return {
    rows: rowsRes.rows || [],
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) }
  };
}

function csvCell(value) {
  let str = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
  if (/[",\r\n]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
  return str;
}

function buildIpdrCsv(rows = [], meta = {}) {
  const lines = [];
  lines.push([csvCell("ISP Name"), csvCell(meta.companyName || ""), csvCell("BTRC License"), csvCell(meta.btrcLicense || "N/A"), csvCell("Generated At"), csvCell(new Date().toISOString())].join(","));
  lines.push("");
  const headers = [
    "Log ID", "Service Type", "Username", "Customer Name", "Phone", "Package",
    "Framed IP", "MAC (Calling Station ID)", "NAS IP", "Session Status",
    "Start Time (UTC)", "Last Seen (UTC)", "End Time (UTC)",
    "Download Bytes", "Upload Bytes", "Total Bytes"
  ];
  lines.push(headers.map(csvCell).join(","));
  for (const r of rows) {
    lines.push([
      r.id, r.service_type, r.username, r.customer_name || "", r.customer_phone || "", r.package_name || "",
      r.framed_ip || "", r.calling_station_id || "", r.nas_ip || "", r.status || "",
      r.started_at ? new Date(r.started_at).toISOString() : "",
      r.last_seen_at ? new Date(r.last_seen_at).toISOString() : "",
      r.ended_at ? new Date(r.ended_at).toISOString() : "",
      r.rx_bytes ?? 0, r.tx_bytes ?? 0, r.total_bytes ?? 0
    ].map(csvCell).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

// Streamed BTRC/IPDR CSV export: chunked OFFSET pages written incrementally,
// so large ranges never load into memory and are never silently capped.
async function streamIpdrCsv(filters = {}, { query = db.query.bind(db), write, meta = {}, chunkSize = 1000, tenantId = null } = {}) {
  if (typeof write !== "function") throw new Error("streamIpdrCsv requires a write(chunk) function");
  const size = Math.min(5000, Math.max(100, Number(chunkSize) || 1000));
  write(buildIpdrCsv([], meta));
  let offset = 0, total = 0;
  for (;;) {
    const { rows } = await searchIpdrLogs({ ...filters, page: Math.floor(offset / size) + 1, limit: size }, { query, maxLimit: size, tenantId });
    if (!rows.length) break;
    // Reuse row formatting: strip the 3 header lines buildIpdrCsv emits.
    write(buildIpdrCsv(rows, meta).split("\r\n").slice(3).join("\r\n"));
    total += rows.length; offset += rows.length;
    if (rows.length < size) break;
  }
  return { rows: total };
}

function buildBtrcSummaryCsv(summary = {}, meta = {}) {
  const lines = [];
  lines.push([csvCell("BTRC Subscriber Compliance Summary"), csvCell(meta.companyName || ""), csvCell("BTRC License"), csvCell(meta.btrcLicense || "N/A"), csvCell("Generated At"), csvCell(new Date().toISOString())].join(","));
  lines.push("");
  lines.push(["Service Type", "Total Subscribers", "Active", "Expired / Suspended", "Other"].map(csvCell).join(","));
  for (const s of summary.byService || []) {
    lines.push([s.service_type, s.total, s.active, s.expired, s.other].map(csvCell).join(","));
  }
  lines.push("");
  lines.push(["Package / Bandwidth Tier", "Rate Limit", "Monthly Price", "Total", "Active", "Expired / Suspended"].map(csvCell).join(","));
  for (const p of summary.byPackage || []) {
    lines.push([p.package_name, p.rate_limit || "", p.price ?? "", p.total, p.active, p.expired].map(csvCell).join(","));
  }
  lines.push("");
  lines.push(["Area / Zone", "Total Subscribers", "Active", "Expired / Suspended"].map(csvCell).join(","));
  for (const a of summary.byArea || []) {
    lines.push([a.area_zone, a.total, a.active, a.expired].map(csvCell).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

async function cleanupExpiredIpdrLogs({ retentionDays, query = db.query.bind(db) } = {}) {
  let days = Number.parseInt(String(retentionDays || ""), 10);
  if (!Number.isFinite(days) || days < 1) {
    try {
      const settings = await appSettings.getAllSettings();
      days = Number.parseInt(String(settings.ipdr_retention_days || DEFAULT_RETENTION_DAYS), 10);
    } catch (_) {
      days = DEFAULT_RETENTION_DAYS;
    }
  }
  days = Math.min(3650, Math.max(30, Number.isFinite(days) ? days : DEFAULT_RETENTION_DAYS));

  let deleted = 0;
  for (;;) {
    // Scoper-safe form: the old WITH ... DELETE ... USING shape cannot be
    // tenant-rewritten (PostgreSQL rejects DELETE FROM a subquery), so the
    // expired-row selection lives in an IN (SELECT ...) predicate instead.
    // Both the outer DELETE and the inner SELECT carry the tenant filter
    // when this runs inside a tenant scope.
    const res = await query(
      `DELETE FROM ipdr_session_logs
        WHERE id IN (
          SELECT id FROM ipdr_session_logs
           WHERE status = 'closed'
             AND COALESCE(ended_at, last_seen_at, created_at) < NOW() - ($1::int * INTERVAL '1 day')
           ORDER BY started_at ASC, id ASC
           LIMIT $2
        )
        RETURNING id`,
      [days, CLEANUP_BATCH_SIZE]
    );
    const count = Number(res.rowCount || 0);
    deleted += count;
    if (count < CLEANUP_BATCH_SIZE) break;
  }
  return { retentionDays: days, deleted };
}

module.exports = {
  normalizeMac,
  syncSessionSnapshot,
  searchIpdrLogs,
  buildSearchWhere,
  buildIpdrCsv,
  streamIpdrCsv,
  buildBtrcSummaryCsv,
  cleanupExpiredIpdrLogs,
  DEFAULT_RETENTION_DAYS
};

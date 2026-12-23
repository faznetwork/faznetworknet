'use strict';

/**
 * 7-day (30-day retained) RX/TX optical signal history for OLTs.
 * All queries are tenant-scoped and non-blocking on sync failures.
 */
const db = require('../../db');

const RETENTION_DAYS = 30;

async function recordSignalHistory(tenantId, deviceId, readings, { prune = true, recordedAt = new Date() } = {}) {
  const tid = Number(tenantId);
  const did = Number(deviceId);
  if (!Number.isSafeInteger(tid) || tid < 1 || !Number.isSafeInteger(did) || did < 1) return { inserted: 0 };
  const rows = (Array.isArray(readings) ? readings : []).filter((r) => r && r.onuId);
  if (!rows.length) return { inserted: 0 };

  const onuIds = [];
  const rxVals = [];
  const txVals = [];
  const statuses = [];
  const reasons = [];
  for (const r of rows) {
    onuIds.push(String(r.onuId).slice(0, 160));
    rxVals.push(r.rxPowerDbm != null && Number.isFinite(Number(r.rxPowerDbm)) ? Number(r.rxPowerDbm) : null);
    txVals.push(r.txPowerDbm != null && Number.isFinite(Number(r.txPowerDbm)) ? Number(r.txPowerDbm) : null);
    statuses.push(String(r.status || 'unknown').slice(0, 24));
    reasons.push(r.offlineReason || r.offline_reason || null);
  }

  const ins = await db.query(
    `INSERT INTO olt_onu_signal_history
       (tenant_id, device_id, onu_id, rx_dbm, tx_dbm, status, offline_reason, recorded_at)
     SELECT $1, $2, u.onu_id, u.rx_dbm, u.tx_dbm, u.status, u.offline_reason, $8
       FROM UNNEST($3::text[], $4::numeric[], $5::numeric[], $6::text[], $7::text[])
         AS u(onu_id, rx_dbm, tx_dbm, status, offline_reason)`,
    [tid, did, onuIds, rxVals, txVals, statuses, reasons, recordedAt]
  );

  if (prune) {
    await db.query(
      `DELETE FROM olt_onu_signal_history
        WHERE tenant_id = $1 AND recorded_at < NOW() - ($2 || ' days')::interval`,
      [tid, String(RETENTION_DAYS)]
    );
  }
  return { inserted: ins.rowCount || rows.length };
}

async function getSignalHistory(tenantId, deviceId, onuId, { days = 7 } = {}) {
  const tid = Number(tenantId);
  const did = Number(deviceId);
  const cleanOnu = String(onuId || '').trim();
  const windowDays = Math.max(1, Math.min(Number(days) || 7, 30));
  if (!Number.isSafeInteger(tid) || tid < 1 || !Number.isSafeInteger(did) || did < 1 || !cleanOnu) {
    return { days: windowDays, points: [], summary: { min_rx: null, max_rx: null, latest_rx: null, trend_delta_dbm: null } };
  }

  const res = await db.query(
    `SELECT rx_dbm AS "rxDbm", tx_dbm AS "txDbm", status, offline_reason AS "offlineReason", recorded_at AS "recordedAt"
       FROM olt_onu_signal_history
      WHERE tenant_id = $1
        AND device_id = $2
        AND onu_id = $3
        AND recorded_at >= NOW() - ($4 || ' days')::interval
      ORDER BY recorded_at ASC`,
    [tid, did, cleanOnu, String(windowDays)]
  );

  const points = (res.rows || []).map((r) => ({
    rx_dbm: r.rxDbm != null ? Number(r.rxDbm) : null,
    tx_dbm: r.txDbm != null ? Number(r.txDbm) : null,
    status: r.status || 'unknown',
    offline_reason: r.offlineReason || null,
    recorded_at: r.recordedAt ? new Date(r.recordedAt).toISOString() : null
  }));

  const rxPoints = points.map((p) => p.rx_dbm).filter((v) => v != null && Number.isFinite(v));
  const minRx = rxPoints.length ? Math.min(...rxPoints) : null;
  const maxRx = rxPoints.length ? Math.max(...rxPoints) : null;
  const latestRx = rxPoints.length ? rxPoints[rxPoints.length - 1] : null;
  const firstRx = rxPoints.length ? rxPoints[0] : null;
  const trendDelta = rxPoints.length >= 2 ? Math.round((latestRx - firstRx) * 100) / 100 : null;

  return {
    days: windowDays,
    points,
    summary: {
      min_rx: minRx,
      max_rx: maxRx,
      latest_rx: latestRx,
      trend_delta_dbm: trendDelta
    }
  };
}

module.exports = {
  RETENTION_DAYS,
  recordSignalHistory,
  getSignalHistory
};

'use strict';

/**
 * Safe background OLT sync scheduler (default every 10 minutes, 5-min floor).
 * Runs per-tenant through the per-device coordinator, skips already-active
 * OLTs, and never passes partial/timed-out reads to outage evaluation.
 */
const db = require('../db');
const tenantContext = require('../services/tenantContext');
const { syncOneOltDevice } = require('../controllers/oltController');

const MIN_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;

let timer = null;
const activeDeviceSyncs = new Set();

function resolveIntervalMs() {
  const configured = Number(process.env.OLT_BACKGROUND_SYNC_INTERVAL_MS);
  if (!Number.isFinite(configured) || configured <= 0) return DEFAULT_INTERVAL_MS;
  return Math.max(MIN_INTERVAL_MS, configured);
}

async function runOltBackgroundSyncOnce({ syncFn = syncOneOltDevice } = {}) {
  const summary = { synced: 0, skipped: 0, failed: 0 };
  let devices = [];
  try {
    const res = await tenantContext.runUnscoped(async () =>
      db.query(
        `SELECT id, tenant_id AS "tenantId", router_id AS "routerId", device_type AS "deviceType",
                name, vendor, model, host(management_ip) AS "managementIp",
                management_port AS "managementPort", management_username AS "managementUsername",
                encrypted_management_password AS "encryptedManagementPassword",
                connection_mode AS "connectionMode", protocol,
                snmp_version AS "snmpVersion", snmp_port AS "snmpPort",
                snmp_community_encrypted AS "snmpCommunityEncrypted",
                technology, oid_overrides AS "oidOverrides", last_seen_at AS "lastSeenAt"
           FROM network_devices
          WHERE device_type = 'olt' AND management_ip IS NOT NULL
          ORDER BY tenant_id, id`
      )
    );
    devices = res.rows || [];
  } catch (err) {
    console.warn('[OLT Background Sync] Device list skipped:', err?.message || err);
    return summary;
  }

  for (const device of devices) {
    const key = `${device.tenantId}:${device.id}`;
    if (activeDeviceSyncs.has(key)) {
      summary.skipped += 1;
      continue;
    }
    activeDeviceSyncs.add(key);
    try {
      await tenantContext.runWithTenant(Number(device.tenantId), async () => {
        await syncFn(device);
      });
      summary.synced += 1;
    } catch (err) {
      summary.failed += 1;
      console.warn(`[OLT Background Sync] Device ${key} sync skipped:`, err?.message || err);
    } finally {
      activeDeviceSyncs.delete(key);
    }
  }
  return summary;
}

function startOltBackgroundSync() {
  if (timer) return timer;
  const intervalMs = resolveIntervalMs();
  timer = setInterval(() => {
    void runOltBackgroundSyncOnce();
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

function stopOltBackgroundSync() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = {
  MIN_INTERVAL_MS,
  DEFAULT_INTERVAL_MS,
  resolveIntervalMs,
  activeDeviceSyncs,
  runOltBackgroundSyncOnce,
  startOltBackgroundSync,
  stopOltBackgroundSync
};
